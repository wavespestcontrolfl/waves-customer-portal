const { randomUUID } = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { etParts, etDateString, addETDays } = require('../../utils/datetime-et');
const featureGates = require('../../config/feature-gates');
const { isEnabled } = featureGates;
const { applyAssignable, absentTechDays } = require('../technician-eligibility');

// Looked up on the module at call time: this file is loaded under many partial
// feature-gates mocks, and a missing reader must read as "gate off".
const adsCapacityWorkDaysLive = () => typeof featureGates.adsCapacityWorkDaysLive === 'function' && featureGates.adsCapacityWorkDaysLive();
// GATE_ADS_GAP_RULE: 'off' | 'shadow' | 'live', same missing-reader rule (a partial mock reads as off).
const adsGapRuleMode = () => (typeof featureGates.adsGapRuleMode === 'function' ? featureGates.adsGapRuleMode() : 'off');
// Route-marked campaigns (metadata.route_line = 'pest' | 'lawn') are owned exclusively by route-fill.js,
// never by general budget-manager automation (adjustBudgets / 7-day gap rule), even while GATE_ADS_ROUTE_FILL_LIVE is off.
const isRouteFillOwned = (c) => Boolean(require('./route-fill').routeLineOf(c));
const isCapacityOrRouteFill = (c) => isCapacityEligibleCampaign(c) || isRouteFillOwned(c);
const canCapacityAdjust = (c) => isCapacityEligibleCampaign(c) && !isRouteFillOwned(c);

function excludeRouteFillCampaigns(campaigns) {
  const routeOwned = campaigns.filter((c) => isRouteFillOwned(c));
  if (routeOwned.length) {
    logger.info(`Budget adjust: left ${routeOwned.length} route-fill campaign(s) alone: ${routeOwned.map((c) => c.campaign_name).join(', ')}`);
  }
  return campaigns.filter((c) => !isRouteFillOwned(c));
}

function buildSetModeUpdateOpts(preventRaise, verifyReadback, expectedLiveBudgetDollars = null) {
  const opts = {};
  if (preventRaise) Object.assign(opts, { requireDirection: 'decrease', allowAtOrBelow: true });
  if (verifyReadback) opts.verifyReadback = true;
  if (expectedLiveBudgetDollars != null) opts.expectedBudgetDollars = expectedLiveBudgetDollars;
  return Object.keys(opts).length ? opts : null;
}

function cappedModeBudget(calculated, mode, restoreCeilingDollars, campaignMetadata) {
  if (mode !== 'base') return calculated;
  const reqCap = Number(restoreCeilingDollars);
  const lockedCents = Number(parseJsonObject(parseJsonObject(campaignMetadata)?.route_fill_stop)?.restoreCeilingCents);
  const lockedCap = Number.isFinite(lockedCents) && lockedCents > 0 ? lockedCents / 100 : Infinity;
  const effectiveCap = Math.min(Number.isFinite(reqCap) && reqCap > 0 ? reqCap : Infinity, lockedCap);
  return Number.isFinite(effectiveCap) ? Math.round(Math.min(calculated, effectiveCap) * 100) / 100 : calculated;
}

function buildRouteFillStopAnchor(campaign, prior, appliedBudget, previousDailyBudget, anchor, googleAdsUpdated) {
  const baseDollars = Number(campaign.daily_budget_base);
  const baseCents = Math.round(baseDollars * 100);
  const floorCents = Math.round(Math.max(0.01, Math.round(baseDollars) / 100) * 100);
  const pre = Number(previousDailyBudget ?? campaign.daily_budget_current);
  const preCents = Number.isFinite(pre) && pre > 0 ? Math.round(pre * 100) : baseCents;
  const intendedStopCents = Math.max(Math.round(appliedBudget * 100), floorCents);
  const priorCeil = prior.restoreCeilingCents || anchor.restoreCeilingCents || null;
  const nextCeil = googleAdsUpdated && priorCeil ? Math.min(priorCeil, preCents, baseCents) : (priorCeil || Math.min(preCents, baseCents));
  const nowIso = anchor.nowIso || new Date().toISOString();
  return {
    stoppedAt: googleAdsUpdated ? nowIso : (prior.stoppedAt || anchor.stoppedAt || nowIso),
    restoreCeilingCents: nextCeil,
    appliedStopCents: prior.appliedStopCents || anchor.appliedStopCents || intendedStopCents,
  };
}
function mergeModeMetadata(campaign, holdPatch, mode, appliedBudget, previousDailyBudget, routeFillStopAnchor, hold, googleAdsUpdated) {
  const anchor = routeFillStopAnchor || (mode === 'stop' && hold?.mode === 'stop' && isRouteFillOwned(campaign) ? {} : null);
  if (!anchor && mode !== 'base') return holdPatch;
  const baseMeta = (holdPatch.metadata ? parseJsonObject(holdPatch.metadata) : parseJsonObject(campaign.metadata)) || {};
  if (mode === 'base') {
    if (!baseMeta.route_fill_stop) return holdPatch;
    const { route_fill_stop: _drop, ...rest } = baseMeta;
    return { metadata: JSON.stringify(rest) };
  }
  if (mode !== 'stop' || !anchor) return holdPatch;
  const prior = parseJsonObject(baseMeta.route_fill_stop) || {};
  return { metadata: JSON.stringify({ ...baseMeta, route_fill_stop: buildRouteFillStopAnchor(campaign, prior, appliedBudget, previousDailyBudget, anchor, googleAdsUpdated) }) };
}
function routeFillLockViolation(campaign, requireRouteLine, expectedStopAt) {
  if (!requireRouteLine) return null;
  if (parseJsonObject(campaign.metadata)?.route_line !== requireRouteLine) {
    return [`"${campaign.campaign_name}" is no longer assigned to route line "${requireRouteLine}".`, { code: 'route_line_changed' }];
  }
  if (campaign.budget_mode === 'spent') {
    return [`"${campaign.campaign_name}" is frozen in spent mode — refusing automatic change.`, { code: 'campaign_spent_mode' }];
  }
  const lockedAnchor = parseJsonObject(parseJsonObject(campaign.metadata)?.route_fill_stop);
  if (expectedStopAt && lockedAnchor?.stoppedAt && lockedAnchor.stoppedAt !== expectedStopAt) {
    return [`"${campaign.campaign_name}" stop anchor changed under lock — refusing stale recovery.`, { code: 'stop_anchor_changed' }];
  }
  return null;
}
function assertLockedModeEligible(campaign, { requireActive, hold, eligible, requireRouteLine, expectedStopAt }) {
  const lockViolation = routeFillLockViolation(campaign, requireRouteLine, expectedStopAt);
  const guardFailure = [
    [campaign.platform !== 'google_ads', `Budget control is not supported for ${campaign.platform} campaigns (managed in Ads Manager)`],
    [requireActive && campaign.status !== 'active', `"${campaign.campaign_name}" is ${campaign.status || 'not active'} — advisor changes only apply to active campaigns.`, { code: 'campaign_inactive' }],
    [hold && !eligible, `Timed holds only apply to active non-branded Google Search campaigns managed by the automatic budget rule ("${campaign.campaign_name}" is not eligible).`, { code: 'hold_not_eligible' }],
    [Boolean(lockViolation), ...(lockViolation || [''])],
  ].find(([failed]) => failed);
  if (guardFailure) throw Object.assign(new Error(guardFailure[1]), guardFailure[2]);
}

function assertLiveBudgetResponse(pushed, campaign) {
  if (!pushed) {
    throw Object.assign(
      new Error(`Google Ads refused the budget update for "${campaign.campaign_name}" — nothing was changed. Check the campaign in Google Ads (shared budgets can't be updated from here).`),
      { code: 'live_push_failed' },
    );
  }
  if (pushed.mismatch) {
    throw Object.assign(
      new Error(`Live Google Ads budget for "${campaign.campaign_name}" drifted ($${pushed.dailyBudget ?? 'unknown'}/day) — refusing automatic raise.`),
      { code: 'live_budget_mismatch', observedBudget: pushed.dailyBudget ?? null },
    );
  }
}

async function pushLiveModeBudget(campaign, mode, newBudget, { lockAcquiredAt, opId, preventRaise, verifyReadback, expectedLiveBudgetDollars }) {
  if (campaign.daily_budget_base == null || !getGoogleAds().isConfigured()) {
    throw Object.assign(
      new Error(`"${campaign.campaign_name}" is linked to a live Google Ads campaign, but the live push can't run (Google Ads API not configured, or no base budget set) — nothing was changed.`),
      { code: 'live_push_unavailable' },
    );
  }
  const updateOpts = buildSetModeUpdateOpts(preventRaise, verifyReadback, expectedLiveBudgetDollars);
  const pushed = updateOpts
    ? await getGoogleAds().updateBudget(campaign.platform_campaign_id, newBudget, updateOpts)
    : await getGoogleAds().updateBudget(campaign.platform_campaign_id, newBudget);
  assertLiveBudgetResponse(pushed, campaign);
  if (pushed.noop) {
    const appliedBudget = Number.isFinite(Number(pushed.dailyBudget)) ? Number(pushed.dailyBudget) : newBudget;
    return { googleAdsUpdated: false, appliedBudget, previousDailyBudget: pushed.previousDailyBudget ?? appliedBudget, pushedCampaign: null };
  }
  const pushedCampaign = {
    campaign, attempted: newBudget, startedAt: lockAcquiredAt, opId,
    preLive: pushed.previousDailyBudget ?? null, preventRaise: Boolean(preventRaise),
    successResult: { campaign: campaign.campaign_name, previousMode: campaign.budget_mode, newMode: mode, newBudget, previousDailyBudget: pushed.previousDailyBudget ?? null, googleAdsUpdated: true, livePushAttempted: true },
  };
  if (pushed.mutated && pushed.success === false) {
    const msg = preventRaise
      ? `Google Ads budget stop for "${campaign.campaign_name}" could not be verified on read-back — leaving lower budget untouched.`
      : `Google Ads budget update for "${campaign.campaign_name}" could not be verified on read-back — compensating rollback required.`;
    throw Object.assign(new Error(msg), { code: 'live_push_readback_failed', pushedCampaign });
  }
  return { googleAdsUpdated: true, appliedBudget: newBudget, previousDailyBudget: pushed.previousDailyBudget ?? null, pushedCampaign };
}

function activeHoldSkipResult(campaign, holdCheckDate) {
  const todayEt = holdCheckDate || etDateString(new Date());
  if (!activeBudgetHold(campaign.metadata, todayEt)) return null;
  return {
    campaign: campaign.campaign_name,
    previousMode: campaign.budget_mode,
    newMode: campaign.budget_mode,
    newBudget: Number(campaign.daily_budget_current),
    googleAdsUpdated: false,
    livePushAttempted: false,
    skipped: 'budget_hold',
    updated: false,
  };
}

function sameModeNoopResult(campaign, mode, newBudget, preventRaise) {
  const expectedCents = Math.round(newBudget * 100);
  const currentCents = Math.round(parseFloat(campaign.daily_budget_current) * 100);
  const stopFloorMatch = preventRaise && mode === 'stop';
  const alreadyMatches = Number.isFinite(currentCents)
    && (stopFloorMatch ? currentCents <= expectedCents : currentCents === expectedCents);
  if (!alreadyMatches) return null;
  return {
    campaign: campaign.campaign_name,
    previousMode: campaign.budget_mode,
    newMode: mode,
    newBudget: stopFloorMatch ? Number(campaign.daily_budget_current) : newBudget,
    googleAdsUpdated: false,
    livePushAttempted: false,
    noop: true,
  };
}

function lockedModeGuardResult(campaign, mode, newBudget, { holdOrClear, allowSameModeReconcile, respectActiveHold, holdCheckDate, preventRaise = false, forceLiveVerify = false }) {
  if (respectActiveHold) {
    const holdSkip = activeHoldSkipResult(campaign, holdCheckDate);
    if (holdSkip) return holdSkip;
  }
  if (mode !== campaign.budget_mode || holdOrClear) return null;
  if (!allowSameModeReconcile) {
    const err = new Error(`"${campaign.campaign_name}" is already in ${mode} mode — nothing to apply.`);
    err.code = 'mode_noop';
    throw err;
  }
  if (forceLiveVerify && mode === 'stop' && preventRaise) return null;
  return sameModeNoopResult(campaign, mode, newBudget, preventRaise);
}

function liveVerifyNoopResult(campaign, mode, appliedBudget, { forceLiveVerify, googleAdsUpdated, holdOrClear, linked, routeFillStopAnchor }) {
  if (!forceLiveVerify || googleAdsUpdated || holdOrClear || campaign.budget_mode !== mode) return null;
  if (mode === 'stop' && routeFillStopAnchor && !parseJsonObject(campaign.metadata)?.route_fill_stop) return null;
  const currentCents = Math.round(parseFloat(campaign.daily_budget_current) * 100);
  const appliedCents = Math.round(appliedBudget * 100);
  if (!Number.isFinite(currentCents) || currentCents !== appliedCents) return null;
  return {
    campaign: campaign.campaign_name,
    previousMode: campaign.budget_mode,
    newMode: mode,
    newBudget: appliedBudget,
    googleAdsUpdated: false,
    livePushAttempted: linked,
    noop: true,
  };
}

async function recoverPreventRaiseStop(bm, target, err) {
  if (await bm.ownOpCommitted(target.opId)) return target.successResult;
  logger.error(`[budget-manager] downward safety stop for ${target.campaign.id} failed after Google push (${err.message}); skipping upward rollback`);
  const code = err?.code === 'live_push_readback_failed' ? 'live_push_readback_failed' : 'live_stop_unverified';
  const msg = code === 'live_push_readback_failed' ? err.message : `Google Ads budget stop succeeded but local recording failed for "${target.campaign.campaign_name}" — leaving lower live budget untouched.`;
  throw Object.assign(new Error(msg), { code, stopPending: true, previousDailyBudget: target.preLive ?? null, attemptedBudget: target.attempted ?? null });
}

async function recoverSetModeFailure(bm, err, pushed, pending, opId) {
  const target = pushed || err?.pushedCampaign;
  if (target?.preventRaise) return recoverPreventRaiseStop(bm, target, err);
  if (target) {
    const recovery = await bm.rollbackAfterLivePush(target.campaign, err, target.attempted, target.startedAt, target.opId, target.preLive);
    if (recovery.code === 'apply_committed') return target.successResult;
    throw recovery;
  }
  if (pending && await bm.ownOpCommitted(opId)) return pending;
  throw err;
}

function assertEmergencyPauseEligible(campaign) {
  if (!campaign) throw new Error('Campaign not found');
  if (campaign.platform !== 'google_ads' || !isRouteFillOwned(campaign) || !campaign.platform_campaign_id) {
    throw new Error(`Emergency pause only applies to linked Google Ads route-fill campaigns ("${campaign.campaign_name}")`);
  }
}

async function runLinkedModePush(campaign, mode, newBudget, opts) {
  if (!campaign.platform_campaign_id) {
    return { linked: false, googleAdsUpdated: false, appliedBudget: newBudget, previousDailyBudget: null, pushedCampaign: null };
  }
  const livePush = await pushLiveModeBudget(campaign, mode, newBudget, opts);
  return { linked: true, ...livePush };
}

// Lazy so requiring budget-manager (e.g. from the scheduler at boot) doesn't
// load the google-ads-api client until a push is actually attempted.
let _googleAds;
function getGoogleAds() { return _googleAds || (_googleAds = require('./google-ads')); }

// Safety cap on a campaign's daily budget before pushing to Google Ads.
// Configurable via ADS_MAX_DAILY_BUDGET (default $1,000/day, bounded below decimal(10,2))
// so a typo or rogue advisor value can never spend five or six figures in a day.
const ENV_MAX_DAILY_BUDGET = Number(process.env.ADS_MAX_DAILY_BUDGET);
const MAX_DAILY_BUDGET = Number.isFinite(ENV_MAX_DAILY_BUDGET) && ENV_MAX_DAILY_BUDGET > 0
  ? Math.min(ENV_MAX_DAILY_BUDGET, 99999999.99)
  : 1000;

// Shared cap guard enforced before EVERY forward Google Ads push (setBudget, setMode,
// and automated adjustBudgets transitions/reconciles).
function assertBudgetWithinCap(amount, campaignName = null) {
  if (Number.isFinite(amount) && amount > MAX_DAILY_BUDGET) {
    const label = campaignName ? ` for "${campaignName}"` : '';
    const err = new Error(`Budget ${amount}${label} exceeds the maximum of ${MAX_DAILY_BUDGET}`);
    err.code = 'budget_cap_exceeded';
    throw err;
  }
}

// Shared W16 direction check against BOTH the recorded base/boundRef and the live current budget,
// so a decrease_budget can never raise live spend when current < base and an increase_budget can never lower it.
function checkBudgetDirection(direction, amount, { baseBudget, currentBudget }) {
  const boundRef = Number.isFinite(baseBudget) && baseBudget > 0 ? baseBudget : currentBudget;
  const liveRef = Number.isFinite(currentBudget) && currentBudget > 0 ? currentBudget : boundRef;
  if (direction === 'increase') {
    const isReconcileUp = Number.isFinite(baseBudget) && amount === baseBudget && liveRef < amount;
    if ((amount <= boundRef && !isReconcileUp) || amount <= liveRef) {
      return `Refusing increase_budget to $${amount}/day because it does not increase the current $${liveRef}/day live budget (base $${boundRef}/day).`;
    }
  } else if (direction === 'decrease') {
    if (amount >= boundRef || amount >= liveRef) {
      return `Refusing decrease_budget to $${amount}/day because it does not decrease the current $${liveRef}/day live budget (base $${boundRef}/day).`;
    }
  }
  return null;
}

// ad_budget_log.reason is a varchar(255). A caller-supplied reason longer than
// that would make the ad_budget_log insert fail AFTER the live Google push (and,
// in setBudget, after the campaign write) — losing the audit row and 500-ing an
// otherwise-successful change. Bound it up front so the audit insert can't fail
// on length. Cron-generated reasons are short by construction.
const MAX_REASON_LEN = 255;

// The capacity rule was built for Search campaigns only. The daily sync stores Google's channel enum as text
// (SEARCH = '2', google-ads.js syncCampaigns), and 'google_search' is the older manual type. Every other type is left
// alone: Google is moving Local Services Ads into pay-per-lead Performance Max campaigns, and a capacity budget pushed
// to one of those would be spend the owner never approved (owner 2026-11-04, PPC gap page option A). A missing type
// is not Search either. The owner's own actions (mode, hold, advisor Apply via setMode/setBudget) are not filtered.
const SEARCH_CAMPAIGN_TYPES = new Set(['2', 'SEARCH', 'google_search']);

// Physical stops per day for the gap window (see getGapWindow): a visit_id group
// is one stop; with no visit_id, the same customer + same window_start + same
// property (NULL for primary home) is one stop; an unclaimed anonymous hold
// (customer_id IS NULL) counts as its own stop instead of collapsing to NULL.
const GAP_STOPS_SQL = `COUNT(DISTINCT CASE
  WHEN visit_id IS NOT NULL THEN 'v:' || visit_id::text
  WHEN customer_id IS NOT NULL THEN 'c:' || customer_id::text || ':' || COALESCE(window_start::text, '') || COALESCE(':' || property_id::text, '')
  ELSE 'h:' || id::text
END) AS stops`;
// Under the caller's campaign row lock: every ad_budget_log writer holds the
// same lock, so a change logged after this check can't slip in before the push.
// Routine autonomous capacity-cron ticks (trigger = 'auto') do not block manual
// or advisor-applied changes.
async function assertNoChangeSince(trx, campaign, since) {
  if (!since) return;
  const recent = await trx('ad_budget_log')
    .where({ campaign_id: campaign.id })
    .where('created_at', '>=', since)
    .where((q) => q.whereNull('trigger').orWhereNot('trigger', 'auto'))
    .first('created_at');
  if (recent) {
    const err = new Error(`"${campaign.campaign_name}" had a budget or mode change in the last 7 days, so this recommendation may repeat or undo it. Make the change manually if it's still right.`);
    err.code = 'recent_change';
    throw err;
  }
}

function boundReason(reason) {
  return String(reason == null ? '' : reason).slice(0, MAX_REASON_LEN);
}


// ---------------------------------------------------------------------------
// Gap-fill rule (GATE_ADS_GAP_RULE): count the technician's open stops over the
// next window_days ET days instead of checking one day. Pure helpers first, so
// the cron, the admin routes and the tests share one definition.
// ---------------------------------------------------------------------------
const GAP_RULE_DEFAULTS = Object.freeze({
  weekday_limit: 12,
  saturday_limit: 8,
  sunday_limit: 0,
  window_days: 7,
  run_at_open: 6,
  stop_below_open: 3,
});
// field -> [min, max]
const GAP_RULE_RANGES = Object.freeze({
  weekday_limit: [0, 30],
  saturday_limit: [0, 30],
  sunday_limit: [0, 30],
  window_days: [1, 14],
  run_at_open: [1, 200],
  stop_below_open: [0, 200],
});
/**
 * The day the ads sell at `now` (ET wall clock): Sunday -> Monday (people plan their week ahead on Sunday; no
 * time-of-day logic), weekday before 2 PM -> today, from 2 PM -> tomorrow. The budget run checks this day's capacity.
 */
function soldDay(now) {
  const { dayOfWeek, hour } = etParts(now);
  if (dayOfWeek === 0 || hour >= 14) return etDateString(addETDays(now, 1));
  return etDateString(now);
}

const GAP_LAST_KEY = 'ads.gap_rule.last';
const GAP_HISTORY_KEY = 'ads.gap_rule.history';
const GAP_HISTORY_MAX = 120;
const ET_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function gapFieldOk(field, v) {
  const [min, max] = GAP_RULE_RANGES[field];
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function parseJsonObject(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v === 'string') {
    try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : null; } catch { return null; }
  }
  return null;
}

// ad_targets.metadata is written unvalidated by PUT /targets, so read it
// defensively: every missing or invalid field falls back to its default. A
// stop_below_open above run_at_open would leave no "keep" band and no valid
// order, so it falls back to the default, capped at run_at_open.
function normalizeGapSettings(targetsMetadata) {
  const stored = parseJsonObject(parseJsonObject(targetsMetadata)?.gap_rule) || {};
  const out = {};
  for (const field of Object.keys(GAP_RULE_DEFAULTS)) {
    out[field] = gapFieldOk(field, stored[field]) ? stored[field] : GAP_RULE_DEFAULTS[field];
  }
  if (out.stop_below_open > out.run_at_open) {
    out.stop_below_open = Math.min(GAP_RULE_DEFAULTS.stop_below_open, out.run_at_open);
  }
  return out;
}

// Validates a PUT body (any subset of the 6 fields) and returns the merged
// settings. { ok:false, error } names the bad field in plain words.
function validateGapSettingsPatch(body, current) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Send an object with the settings to change.' };
  const patch = {};
  for (const [field, v] of Object.entries(body)) {
    if (!(field in GAP_RULE_DEFAULTS)) return { ok: false, error: `${field} is not a gap-rule setting.` };
    if (!gapFieldOk(field, v)) {
      const [min, max] = GAP_RULE_RANGES[field];
      return { ok: false, error: `${field} must be a whole number from ${min} to ${max}.` };
    }
    patch[field] = v;
  }
  if (!Object.keys(patch).length) return { ok: false, error: 'Send at least one setting to change.' };
  const merged = { ...current, ...patch };
  if (merged.stop_below_open > merged.run_at_open) {
    return { ok: false, error: 'stop_below_open must not be more than run_at_open.' };
  }
  return { ok: true, patch, merged };
}

// 'base' | 'stop' | 'keep' for a total of open stops; never campaign-specific.
function gapBand(totalOpen, settings) {
  if (totalOpen >= settings.run_at_open) return 'base';
  if (totalOpen < settings.stop_below_open) return 'stop';
  return 'keep';
}

// The campaign-level decision: between the thresholds a campaign keeps its
// state, and a 'spent' campaign (frozen at today's spend) maps to whichever of
// base or stop its current budget is closer to. Never returns 'spent'.
function decideGapMode(totalOpen, settings, campaign) {
  const band = gapBand(totalOpen, settings);
  if (band !== 'keep') return band;
  if (campaign.budget_mode === 'stop') return 'stop';
  if (campaign.budget_mode === 'spent') {
    return parseFloat(campaign.daily_budget_current) < parseFloat(campaign.daily_budget_base) ? 'stop' : 'base';
  }
  return 'base';
}

// The owner's hold (ad_campaigns.metadata.budget_hold) while it is valid and
// its inclusive ET end date has not passed. Anything malformed or expired is
// ignored, so a bad row can never freeze a budget.
function activeBudgetHold(campaignMetadata, todayEt) {
  const hold = parseJsonObject(parseJsonObject(campaignMetadata)?.budget_hold);
  if (!hold || (hold.mode !== 'base' && hold.mode !== 'stop')) return null;
  if (typeof hold.until !== 'string' || !ET_DATE_RE.test(hold.until) || hold.until < todayEt) return null;
  return hold;
}

function holdLogReason(hold) {
  return `Hold: ${hold.mode} until ${hold.until} (set in the portal)`;
}

const STOP_HOLD_LOG_RE = /^Hold: stop until \d{4}-\d{2}-\d{2} \(set in the portal\)/;

// Verify under FOR UPDATE that the given timed 'stop' hold (or an unbroken chain of
// stop-hold extensions ending at this hold) actually moved the campaign into 'stop'
// (previous_mode !== 'stop') and that no newer budget change superseded it. If the
// campaign was already manually stopped before the hold was applied, return false so
// clearing/expiring the hold preserves that original stop.
async function holdCausedCurrentThrottle(trx, campaign, hold) {
  if (!hold || hold.mode !== 'stop' || campaign?.budget_mode !== 'stop') return false;
  const recentLogs = await trx('ad_budget_log')
    .where({ campaign_id: campaign.id })
    .orderBy('created_at', 'desc')
    .limit(20)
    .select('previous_mode', 'new_mode', 'reason', 'created_at');
  if (!Array.isArray(recentLogs) || recentLogs.length === 0) return false;
  const latest = recentLogs[0];
  if (latest.new_mode !== 'stop' || !String(latest.reason || '').startsWith(holdLogReason(hold))) {
    return false;
  }
  for (const entry of recentLogs) {
    if (entry.new_mode !== 'stop' || !STOP_HOLD_LOG_RE.test(String(entry.reason || ''))) {
      return false;
    }
    if (entry.previous_mode && entry.previous_mode !== 'stop') {
      return true;
    }
  }
  return false;
}

// Weekday of an ET calendar-date string (0 = Sunday). Noon UTC keeps the
// date's own weekday whatever the zone or DST.
function etDateWeekday(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}

function isCapacityEligibleCampaign(c) {
  if (!c || c.status !== 'active' || c.platform !== 'google_ads') return false;
  if (!SEARCH_CAMPAIGN_TYPES.has(String(c.campaign_type ?? ''))) return false;
  return c.is_branded !== true && String(c.intent_type || '').toLowerCase() !== 'branded';
}

function isBrandedSearchCampaign(c) {
  if (!c || c.status !== 'active' || c.platform !== 'google_ads') return false;
  if (!SEARCH_CAMPAIGN_TYPES.has(String(c.campaign_type ?? ''))) return false;
  return c.is_branded === true || String(c.intent_type || '').toLowerCase() === 'branded';
}

class BudgetManager {
  /**
   * The active Google campaigns the capacity rule may change: non-branded Search
   * only (SEARCH_CAMPAIGN_TYPES, excluding is_branded / intent_type='branded').
   * Any other active Google campaign is named in the log on every run, so a
   * campaign the rule leaves alone is visible.
   */
  async listCapacityCampaigns() {
    const rows = await db('ad_campaigns').where('status', 'active').where('platform', 'google_ads');
    const isBranded = (c) => c.is_branded === true || String(c.intent_type || '').toLowerCase() === 'branded';
    const nonSearch = rows.filter((c) => !SEARCH_CAMPAIGN_TYPES.has(String(c.campaign_type ?? '')));
    if (nonSearch.length) {
      const names = nonSearch.map((c) => `${c.campaign_name} (type ${c.campaign_type ?? 'none'})`).join(', ');
      logger.info(`Budget adjust: left ${nonSearch.length} non-Search campaign(s) alone: ${names}`);
    }
    const branded = rows.filter((c) => !nonSearch.includes(c) && isBranded(c));
    if (branded.length) {
      const names = branded.map((c) => c.campaign_name).join(', ');
      logger.info(`Budget adjust: left ${branded.length} branded campaign(s) alone: ${names}`);
    }
    const todayEt = etDateString(new Date());
    // Any non-capacity-eligible campaign (branded Search or non-Search) that still carries
    // an expired timed hold from before holds were restricted must be inspected under lock:
    // restore to base ONLY if the expired stop hold itself caused the current throttle, and
    // otherwise clear only the stale hold metadata.
    this._expiredNonAutomatedHolds = rows.filter((c) => {
      if (isCapacityOrRouteFill(c)) return false;
      const rawHold = parseJsonObject(parseJsonObject(c.metadata)?.budget_hold);
      return Boolean(rawHold) && !activeBudgetHold(c.metadata, todayEt);
    });
    // Branded Search campaigns left throttled without a timed hold by the previous
    // capacity rule are checked against ad_budget_log and surfaced for owner review.
    this._legacyBrandedCandidates = branded.filter((c) => (
      c.budget_mode && c.budget_mode !== 'base'
      && !parseJsonObject(parseJsonObject(c.metadata)?.budget_hold)
    ));
    return rows.filter((c) => isCapacityEligibleCampaign(c));
  }

  /**
   * Identify branded Search campaigns that are currently throttled (budget_mode !== 'base',
   * no stored timed hold) whose latest ad_budget_log entry was an automatic throttle
   * (trigger='auto') from the prior capacity rule. Runs zero DB queries when no branded
   * campaign is throttled.
   */
  async findLegacyAutoThrottledBranded(rows) {
    const candidates = (Array.isArray(rows) ? rows : []).filter((c) => (
      isBrandedSearchCampaign(c)
      && c.budget_mode && c.budget_mode !== 'base'
      && !parseJsonObject(parseJsonObject(c.metadata)?.budget_hold)
    ));
    if (!candidates.length) return [];
    const flagged = [];
    for (const campaign of candidates) {
      const latestLog = await db('ad_budget_log')
        .where({ campaign_id: campaign.id })
        .orderBy('created_at', 'desc')
        .first('new_mode', 'trigger', 'reason', 'created_at');
      if (latestLog && latestLog.trigger === 'auto' && latestLog.new_mode === campaign.budget_mode) {
        flagged.push({ campaign, latestLog });
      }
    }
    return flagged;
  }

  async surfaceLegacyAutoThrottledBranded(candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return [];
    let flagged = [];
    try {
      flagged = await this.findLegacyAutoThrottledBranded(candidates);
    } catch (err) {
      logger.warn(`Budget adjust: could not check branded campaigns for prior automatic throttles: ${err.message}`);
      return [];
    }
    for (const { campaign, latestLog } of flagged) {
      logger.warn(`Budget adjust: branded campaign ${campaign.campaign_name} is still in ${campaign.budget_mode} ($${campaign.daily_budget_current}/day vs $${campaign.daily_budget_base}/day base) from a prior automatic throttle (${latestLog.reason || 'auto'}) — review and restore base budget manually`);
      try {
        await require('../admin-alert-compose').raiseAdminAlert('alert', {
          area: 'Ads',
          action: 'review branded campaign left throttled',
          why: 'A branded Search campaign is still throttled by the old automatic capacity rule.',
          severity: 'needs-you',
          who: 'person',
          link: '/admin/ppc',
          subject: { type: 'campaign', id: String(campaign.id) },
          doneWhen: 'campaign_budget_reviewed',
        }, {
          bellDefault: true,
          dedupeKey: `branded-legacy-auto-throttle:${campaign.id}`,
          detail: `Branded Search campaign "${campaign.campaign_name}" is still in "${campaign.budget_mode}" mode ($${campaign.daily_budget_current}/day vs $${campaign.daily_budget_base}/day base) from a prior automatic capacity throttle (${latestLog.reason || 'auto'}). Automatic capacity throttling no longer touches branded Search campaigns — review and restore its base budget if intended.`,
          metadata: {
            campaign_id: campaign.id,
            campaign_name: campaign.campaign_name,
            budget_mode: campaign.budget_mode,
            daily_budget_current: campaign.daily_budget_current,
            daily_budget_base: campaign.daily_budget_base,
            prior_log_reason: latestLog.reason || null,
          },
        });
      } catch (alertErr) {
        logger.warn(`Budget adjust: failed to raise review alert for legacy auto-throttled branded campaign ${campaign.campaign_name}: ${alertErr.message}`);
      }
    }
    return flagged;
  }

  /**
   * Release expired timed holds on non-capacity-eligible campaigns (e.g. branded Search
   * or non-Search campaigns that received a hold before holds were restricted). Restores
   * a throttled campaign back to base budget ONLY when the expired hold itself was a
   * 'stop' hold that caused the current throttle (verified from ad_budget_log under
   * FOR UPDATE with no newer superseding budget change); otherwise clears only the
   * stale metadata.budget_hold.
   */
  async releaseExpiredNonAutomatedHolds(candidates, now, todayEt) {
    const totals = { changed: 0, failed: 0 };
    if (!Array.isArray(candidates) || candidates.length === 0) return totals;
    for (const listed of candidates) {
      let restorePushed = null;
      let outcome = null;
      const opId = randomUUID();
      try {
        await db.transaction(async (trx) => {
          const campaign = await trx('ad_campaigns').where({ id: listed.id }).forUpdate().first();
          const lockAcquiredAt = new Date();
          if (!campaign || campaign.status !== 'active' || campaign.platform !== 'google_ads') return;
          if (isCapacityOrRouteFill(campaign)) return;
          const meta = parseJsonObject(campaign.metadata) || {};
          const rawHold = parseJsonObject(meta.budget_hold);
          if (!rawHold || activeBudgetHold(campaign.metadata, todayEt)) return;
          const { budget_hold: removed, ...rest } = meta;
          const clearedMeta = JSON.stringify({
            ...rest,
            budget_hold_cleared: {
              at: now.toISOString(),
              by: 'system:expired_hold',
              mode: removed.mode || null,
              until: removed.until || null,
            },
          });
          // Verify under the lock that the expired hold itself caused the current throttle
          // and no newer budget change superseded it before restoring ad spend.
          const holdCausedThrottle = await holdCausedCurrentThrottle(trx, campaign, rawHold);
          if (holdCausedThrottle) {
            const restoredBudget = this.calculateBudget(campaign, 'base');
            const linked = Boolean(campaign.platform_campaign_id);
            let pushedLive = false;
            if (linked) {
              // Linked campaigns MUST confirm live restoration on Google Ads before clearing the
              // expired hold — if live push is disabled, unconfigured, or base is null, retain the
              // hold so the campaign cannot stay throttled on Google while local state says base.
              if (!isEnabled('adsBudgetLivePush') || campaign.daily_budget_base == null || !getGoogleAds().isConfigured()) {
                logger.warn(`Budget: retaining expired hold on linked non-automated campaign ${campaign.campaign_name} until live Google restoration is available`);
                return;
              }
              if (restoredBudget > MAX_DAILY_BUDGET) {
                logger.error(`Budget: ${campaign.campaign_name} expired hold restore to base ($${restoredBudget}/day) refused — exceeds daily safety cap of $${MAX_DAILY_BUDGET}`);
                outcome = 'failed';
                return;
              }
              const pushed = await getGoogleAds().updateBudget(campaign.platform_campaign_id, restoredBudget);
              if (!pushed) {
                logger.error(`Budget: ${campaign.campaign_name} expired hold restore NOT applied — Google Ads push failed; will retry next run`);
                outcome = 'failed';
                return;
              }
              pushedLive = true;
              restorePushed = { campaign, attempted: restoredBudget, startedAt: lockAcquiredAt, opId, preLive: pushed?.previousDailyBudget ?? null };
            }
            await trx('ad_campaigns').where({ id: campaign.id }).update({
              budget_mode: 'base',
              daily_budget_current: restoredBudget,
              metadata: clearedMeta,
              updated_at: new Date(),
            });
            await trx('ad_budget_log').insert({
              campaign_id: campaign.id,
              campaign_name: campaign.campaign_name,
              previous_mode: campaign.budget_mode,
              new_mode: 'base',
              previous_budget: campaign.daily_budget_current,
              new_budget: restoredBudget,
              reason: boundReason(`Expired hold released on non-automated campaign — restored to base${pushedLive ? ' (pushed to Google Ads)' : ''}`),
              trigger: 'auto',
              op_id: opId,
              google_ads_updated: pushedLive,
              created_at: new Date(),
            });
            outcome = 'changed';
            logger.info(`Budget: released expired hold on non-automated campaign ${campaign.campaign_name} (${campaign.budget_mode}→base, $${restoredBudget}/day)`);
          } else {
            await trx('ad_campaigns').where({ id: campaign.id }).update({
              metadata: clearedMeta,
              updated_at: new Date(),
            });
            logger.info(`Budget: cleared expired hold metadata on non-automated campaign ${campaign.campaign_name}`);
          }
        });
      } catch (err) {
        if (restorePushed) {
          const rollback = await this.rollbackAfterLivePush(
            restorePushed.campaign, err, restorePushed.attempted, restorePushed.startedAt, restorePushed.opId, restorePushed.preLive,
          );
          if (rollback.code === 'apply_committed') {
            outcome = 'changed';
            logger.info(`Budget adjust: ${listed.campaign_name} expired-hold restore COMMIT ack was lost but is durable — no compensation needed`);
          } else {
            outcome = 'failed';
            logger.error(`Budget adjust: ${listed.campaign_name} expired-hold persist failed after live push — ${rollback.message}`);
          }
        } else {
          outcome = 'failed';
          logger.error(`Budget adjust: failed to release expired hold on ${listed.campaign_name}: ${err.message}`);
        }
      }
      if (outcome === 'changed') totals.changed += 1;
      else if (outcome === 'failed') totals.failed += 1;
    }
    return totals;
  }

  /**
   * Core budget adjustment — runs every 2 hours via cron.
   *
   * Sunday algorithm: always check Monday's capacity, full power.
   * Weekday <2PM: check today.  Weekday >=2PM: check tomorrow.
   *
   * With the adsBudgetLivePush gate on, each mode change is pushed to the
   * Google Ads API before being committed locally; with it off, changes are
   * DB-only intent tracking (dashboard/advisor state, no real spend change).
   * Gate-on runs with no mode transition also reconcile drift — a recorded
   * mode whose budget never reached Google (shadow-written while the gate
   * was off, or a failed manual push) is re-pushed.
   */
  async adjustBudgets() {
    const now = new Date();
    // Read ET wall-clock — server is UTC, getDay/getHours would be 4-5h off.
    const { dayOfWeek, hour } = etParts(now);

    let checkDate = soldDay(now);

    // Read once per run, at call time. 'off' (the default) takes today's
    // exact path below: no settings read, no hold read, no extra query.
    const gapMode = adsGapRuleMode();
    if (gapMode !== 'live') {
      logger.info(`Budget adjust: checking capacity for ${checkDate} (${dayOfWeek === 0 ? 'Sunday→Monday' : hour < 14 ? 'today' : 'tomorrow'})`);
    }

    // Only campaigns we can control remotely. Meta (platform='facebook') is
    // ingested read-only (no Marketing API budget control here), so this
    // capacity-based budget automation must not throttle Meta budgets locally —
    // that would drift the dashboard from Ads Manager until the next Meta sync.
    // Of the Google ones, only Search campaigns (listCapacityCampaigns).
    this._expiredNonAutomatedHolds = [];
    this._legacyBrandedCandidates = [];
    const campaigns = excludeRouteFillCampaigns(await this.listCapacityCampaigns());
    const expiredNonAutomatedHolds = this._expiredNonAutomatedHolds || [];
    const legacyBrandedCandidates = this._legacyBrandedCandidates || [];
    this._expiredNonAutomatedHolds = [];
    this._legacyBrandedCandidates = [];
    const targets = await db('ad_targets').first();
    const thresholds = {
      green: parseFloat(targets?.capacity_green_max || 70),
      yellow: parseFloat(targets?.capacity_yellow_max || 85),
      orange: parseFloat(targets?.capacity_orange_max || 95),
    };

    const summary = { evaluated: 0, changed: 0, failed: 0 };
    const todayEt = etDateString(now);
    // Live: the 7-day window and its totals are computed ONCE here and shared
    // by every campaign. Shadow: the old rule acts below and the gap rule is
    // only recorded after the loop.
    let gap = null;
    const gapCampaigns = [];
    if (gapMode === 'live') {
      try {
        gap = await this.evaluateGapRule(now, targets, { strictBlackouts: true });
      } catch (err) {
        // No window, no decision: leave every budget as it is (the old rule is
        // not a fallback) and let the cron record the failed tick.
        logger.error(`[ads-gap-rule live] window failed, no budget changed: ${err.message}`);
        return { evaluated: campaigns.length, changed: 0, failed: campaigns.length };
      }
      checkDate = gap.window_start;
      logger.info(`[ads-gap-rule live] open ${gap.total_open} in ${gap.window_start}..${gap.window_end} -> ${gap.decision}`);
    }

    for (const listed of campaigns) {
      // Set once Google accepts a TRANSITION push inside the transaction —
      // if the local writes (or COMMIT) then fail, PostgreSQL rolls the row
      // back while Google keeps the new amount, so the catch compensates via
      // the same lock-reacquiring rollback the advisor apply uses. The
      // reconcile branch never sets it: its push moves Google TOWARD the
      // recorded local state, so a failed write self-heals next run and a
      // rollback would undo a correct fix.
      let cronPushed = null;
      let outcome = null; // 'changed' | 'failed', set where the run decides it
      const opId = randomUUID();
      summary.evaluated += 1;
      try {
        const area = listed.target_area || 'general';
        let pct;
        let newMode;
        if (gap) {
          pct = gap.capacity_pct;
        } else {
          const capacity = await this.getCapacityForArea(area, checkDate);
          pct = capacity.utilizationPct;

          if (pct <= thresholds.green) {
            newMode = 'base'; // Full budget
          } else if (pct <= thresholds.yellow) {
            newMode = 'spent'; // Cap at today's spend level
          } else if (pct <= thresholds.orange) {
            newMode = 'spent'; // Hard cap
          } else {
            newMode = 'stop'; // 1% budget (never pause — kills QS)
          }

          if (gapMode === 'shadow') gapCampaigns.push({ id: listed.id, old_rule_mode: newMode });
        }

        // The guard→push→persist below runs against a FOR UPDATE re-read of
        // the row, inside one transaction — the same lock the advisor apply
        // holds. Without it, this cron could push a stale mode's budget from
        // its unlocked list read, block on the advisor's lock, then commit
        // its stale amount OVER the advisor's newer one (DB saying stopped
        // while Google runs the advisor budget until the next reconcile).
         
        await db.transaction(async (trx) => {
          const campaign = await trx('ad_campaigns').where({ id: listed.id }).forUpdate().first();
          // Supersession anchor for the rollback: taken AFTER the lock is
          // held (capacity math above can take a while — a writer committing
          // during it is already reflected in this locked snapshot).
          const lockAcquiredAt = new Date();
          if (!canCapacityAdjust(campaign)) return;

          // Holds and the live gap rule decide from the LOCKED row, so a hold set
          // or cleared (or a mode changed) since the list read is what they see.
          // An active manual hold stored on the campaign is ALWAYS honored (even if
          // GATE_ADS_GAP_RULE is flipped off, reading zero extra tables). Without a
          // hold, live uses the gap decision and shadow/off keep the old rule's mode.
          let transitionReason = null;
          const held = activeBudgetHold(campaign.metadata, todayEt);
          if (held) {
            newMode = held.mode;
            transitionReason = holdLogReason(held);
          } else if (gap) {
            newMode = decideGapMode(gap.total_open, gap.settings, campaign);
            transitionReason = gap.reason;
          }
          if (gap) gapCampaigns.push({ id: campaign.id, new_mode: newMode });

        if (newMode !== campaign.budget_mode) {
          const newBudget = this.calculateBudget(campaign, newMode);

          // Push to Google FIRST, then commit locally — daily_budget_current
          // must never record a budget Google isn't actually running. On a
          // failed push we skip the local write entirely so the next 2-hour
          // run retries the same transition. Gate off / unlinked campaign /
          // missing API creds keep the legacy DB-only intent tracking — as
          // does a NULL daily_budget_base: calculateBudget falls back to $20
          // there, and an invented fallback must never become a real Google
          // budget. Once sync backfills (or the owner sets) the base, the
          // reconcile branch below converges Google onto the recorded mode.
          let pushedLive = false;
          if (isEnabled('adsBudgetLivePush') && campaign.platform_campaign_id && campaign.daily_budget_base != null && getGoogleAds().isConfigured()) {
            if (newBudget > MAX_DAILY_BUDGET) {
              logger.error(`Budget: ${campaign.campaign_name} ${campaign.budget_mode}→${newMode} ($${newBudget}/day) refused — exceeds daily safety cap of $${MAX_DAILY_BUDGET}`);
              outcome = 'failed';
              return;
            }
            const pushed = await getGoogleAds().updateBudget(campaign.platform_campaign_id, newBudget);
            if (!pushed) {
              logger.error(`Budget: ${campaign.campaign_name} ${campaign.budget_mode}→${newMode} NOT applied — Google Ads push failed; will retry next run`);
              outcome = 'failed';
              return;
            }
            pushedLive = true;
            cronPushed = { campaign, attempted: newBudget, startedAt: lockAcquiredAt, opId, preLive: pushed?.previousDailyBudget ?? null };
          }

          await trx('ad_campaigns').where({ id: campaign.id }).update({
            budget_mode: newMode,
            daily_budget_current: newBudget,
            updated_at: new Date(),
          });

          await trx('ad_budget_log').insert({
            campaign_id: campaign.id,
            campaign_name: campaign.campaign_name,
            previous_mode: campaign.budget_mode,
            new_mode: newMode,
            previous_budget: campaign.daily_budget_current,
            new_budget: newBudget,
            reason: transitionReason != null
              ? boundReason(transitionReason)
              : `Capacity ${pct.toFixed(0)}% for ${area} on ${checkDate}${pushedLive ? ' — pushed to Google Ads' : ''}`,
            trigger: 'auto',
            capacity_pct: pct,
            check_date: checkDate,
            op_id: opId,
            google_ads_updated: pushedLive,
            created_at: new Date(),
          });
          outcome = 'changed';

          logger.info(`Budget: ${campaign.campaign_name} ${campaign.budget_mode}→${newMode} (capacity ${pct.toFixed(0)}%${pushedLive ? ', pushed to Google Ads' : ', local only'})`);
        } else if (isEnabled('adsBudgetLivePush') && campaign.platform_campaign_id && campaign.daily_budget_base != null && getGoogleAds().isConfigured()) {
          // No transition this run, but the recorded mode may never have
          // reached Google: modes shadow-written before the gate was enabled
          // (or committed by a manual setMode whose push failed) leave
          // budget_mode at e.g. 'stop' while Google runs the old budget — and
          // since the mode already matches, the transition branch above never
          // fires to correct it. The daily sync writes Google's live amount
          // back into daily_budget_current, so a mismatch between that and
          // the mode's calculated budget is exactly this drift. Push the
          // mode's budget to reconcile. 'spent' is freeze-at-current by
          // definition, so it can never trigger this.
          // Compare in integer cents: daily_budget_current is decimal(10,2),
          // so a sub-cent expected value (pre-rounding stop budgets) or float
          // representation would otherwise read as permanent drift and
          // re-push the same budget every run. NULL current (never synced,
          // never set) is skipped — the daily sync populates it within a day.
          const expectedBudget = this.calculateBudget(campaign, campaign.budget_mode);
          const expectedCents = Math.round(expectedBudget * 100);
          const currentCents = Math.round(parseFloat(campaign.daily_budget_current) * 100);
          const stopCents = Math.round(this.calculateBudget(campaign, 'stop') * 100);
          // W01: when the owner manually lowers a live Google Ads budget while in 'base'
          // mode (currentCents < expectedCents and strictly above the 1% stop floor), do
          // NOT push it back up — only heal a failed restore that is still stuck at/below
          // the 1% stop throttle floor.
          const isManualLowerInBase = campaign.budget_mode === 'base'
            && Number.isFinite(currentCents)
            && currentCents < expectedCents
            && currentCents > stopCents;
          if (isManualLowerInBase) {
            logger.info(`Budget: ${campaign.campaign_name} live Google budget ($${(currentCents / 100).toFixed(2)}) is below base ($${expectedBudget.toFixed(2)}) in base mode — respecting lower live budget`);
          } else if (Number.isFinite(currentCents) && currentCents !== expectedCents) {
            if (expectedBudget > MAX_DAILY_BUDGET) {
              logger.error(`Budget: ${campaign.campaign_name} reconcile ($${expectedBudget}/day) refused — exceeds daily safety cap of $${MAX_DAILY_BUDGET}`);
              outcome = 'failed';
              return;
            }
            const pushed = await getGoogleAds().updateBudget(campaign.platform_campaign_id, expectedBudget);
            if (!pushed) {
              logger.error(`Budget: ${campaign.campaign_name} reconcile of ${campaign.budget_mode} budget NOT applied — Google Ads push failed; will retry next run`);
              outcome = 'failed';
              return;
            }

            await trx('ad_campaigns').where({ id: campaign.id }).update({
              daily_budget_current: expectedBudget,
              updated_at: new Date(),
            });

            await trx('ad_budget_log').insert({
              campaign_id: campaign.id,
              campaign_name: campaign.campaign_name,
              previous_mode: campaign.budget_mode,
              new_mode: campaign.budget_mode,
              previous_budget: campaign.daily_budget_current,
              new_budget: expectedBudget,
              reason: `Reconcile: local ${campaign.budget_mode} budget was not live on Google — pushed to Google Ads`,
              trigger: 'auto',
              capacity_pct: pct,
              check_date: checkDate,
              op_id: opId,
              google_ads_updated: true,
              created_at: new Date(),
            });

            outcome = 'changed';
            logger.info(`Budget: ${campaign.campaign_name} reconciled ${campaign.budget_mode} budget to ${expectedBudget} (pushed to Google Ads)`);
          }
        }
        });
      } catch (err) {
        if (cronPushed) {
          const rollback = await this.rollbackAfterLivePush(cronPushed.campaign, err, cronPushed.attempted, cronPushed.startedAt, cronPushed.opId, cronPushed.preLive);
          if (rollback.code === 'apply_committed') {
            outcome = 'changed';
            logger.info(`Budget adjust: ${listed.campaign_name} COMMIT ack was lost but the change is durable — no compensation needed`);
          } else {
            outcome = 'failed';
            logger.error(`Budget adjust: ${listed.campaign_name} persist failed after live push — ${rollback.message}`);
          }
        } else {
          outcome = 'failed';
          logger.error(`Budget adjust failed for ${listed.campaign_name}: ${err.message}`);
        }
      }
      if (outcome === 'changed') summary.changed += 1;
      else if (outcome === 'failed') summary.failed += 1;
    }

    const expiredResults = await this.releaseExpiredNonAutomatedHolds(expiredNonAutomatedHolds, now, todayEt);
    summary.changed += expiredResults.changed;
    summary.failed += expiredResults.failed;

    await this.surfaceLegacyAutoThrottledBranded(legacyBrandedCandidates);

    // Record what the gap rule decided (live) or would have decided (shadow).
    // A recording problem never touches the budgets the loop already settled; it
    // sets summary.recordFailed (only on failure) so the cron can report it.
    if (gapMode === 'shadow') {
      try {
        const shadow = await this.evaluateGapRule(now, targets);
        logger.info(`[ads-gap-rule shadow] open ${shadow.total_open} in ${shadow.window_start}..${shadow.window_end} -> ${shadow.decision}`);
        await this.recordGapRun('shadow', now, shadow, gapCampaigns);
      } catch (err) {
        summary.recordFailed = true;
        logger.error(`[ads-gap-rule shadow] could not record the decision: ${err.message}`);
      }
    } else if (gapMode === 'live') {
      try {
        await this.recordGapRun('live', now, gap, gapCampaigns);
      } catch (err) {
        summary.recordFailed = true;
        logger.error(`[ads-gap-rule live] could not record the decision: ${err.message}`);
      }
    }

    return summary;
  }

  /**
   * Gap-fill window: the next window_days ET dates, starting TOMORROW. Per
   * day, stops = PHYSICAL stops on a live route (one grouped query for the
   * whole window — the cron runs every 2 hours), limit = technicians who work
   * that date × the weekday / Saturday / Sunday limit.
   *
   * Physical stops are counted the way the dispatcher counts them
   * (auto-dispatch/route-model.js groupUnit / physicalStops): a visit_id group
   * (a combo visit) is ONE stop; a legacy null-visit_id co-visit (same customer,
   * same promised window) is ONE stop; one customer with two different windows
   * is TWO stops. Counting distinct customers undercounted that last case and
   * overstated room.
   *
   * One deliberate difference: the dispatcher leaves windowless placeholders
   * (window_start NULL, a due-date recurring child not yet placed) out of route
   * scoring (candidate-slots.js loadDayStopRows). Ads KEEPS them. They are work
   * due that week, and leaving them out would overstate open room and spend
   * money on leads the crew cannot take. A customer's windowless rows on one day
   * count as one stop.
   */
  /** Company blackout / holiday closure dates in [start, end]. In strict mode (live gap rule), propagate read errors so holidays never look open. */
  async getBlackoutDatesForWindow(start, end, { strict = false } = {}) {
    try {
      const { getBlackoutDates } = require('../scheduling/blackout-dates');
      const dates = await getBlackoutDates(start, end, db, { strict });
      return dates instanceof Set ? dates : new Set(dates || []);
    } catch (err) {
      if (strict) throw err;
      return new Set();
    }
  }

  async getGapWindow(now, settings, { strictBlackouts = false } = {}) {
    const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
    const dates = [];
    for (let i = 1; i <= settings.window_days; i += 1) dates.push(etDateString(addETDays(now, i)));
    const start = dates[0];
    const end = dates[dates.length - 1];
    const [rows, blackouts] = await Promise.all([
      db('scheduled_services')
        .whereBetween('scheduled_date', [start, end])
        .whereNotIn('status', NOT_A_ROUTE_STOP_STATUSES)
        .where(function () {
          // A claimed booking (customer_id IS NOT NULL) counts even if reservation_expires_at
          // was left populated; an unclaimed hold counts only while not expired.
          this.whereNotNull('customer_id')
            .orWhereNull('reservation_expires_at')
            .orWhere('reservation_expires_at', '>', db.fn.now());
        })
        .groupBy('scheduled_date')
        .select(db.raw('scheduled_date::text AS day'))
        .select(db.raw(GAP_STOPS_SQL)),
      this.getBlackoutDatesForWindow(start, end, { strict: strictBlackouts }),
    ]);
    const stopsByDay = new Map(rows.map((r) => [String(r.day).slice(0, 10), parseInt(r.stops, 10) || 0]));

    const days = [];
    for (const date of dates) {
      const weekday = etDateWeekday(date);
      const perTech = weekday === 6 ? settings.saturday_limit : weekday === 0 ? settings.sunday_limit : settings.weekday_limit;
      const closed = blackouts.has(date);
      const techs = closed ? 0 : await this.getTechCountForArea('general', date, { workDays: true });
      const stops = stopsByDay.get(date) || 0;
      const limit = closed ? 0 : techs * perTech;
      days.push({ date, stops, techs, limit, open: Math.max(0, limit - stops), ...(closed ? { blackout: true } : {}) });
    }
    const sum = (k) => days.reduce((n, d) => n + d[k], 0);
    return { window_start: start, window_end: end, days, total_open: sum('open'), total_limit: sum('limit'), total_stops: sum('stops') };
  }

  /** Window + thresholds + the log reason, for the cron and the admin GET route. */
  async evaluateGapRule(now, targets, { strictBlackouts = false } = {}) {
    const settings = normalizeGapSettings(targets?.metadata);
    const win = await this.getGapWindow(now, settings, { strictBlackouts });
    return {
      settings,
      ...win,
      decision: gapBand(win.total_open, settings),
      capacity_pct: win.total_limit > 0 ? Math.round((100 * win.total_stops) / win.total_limit) : 100,
      reason: `Gap rule: ${win.total_open} open stops ${win.window_start}..${win.window_end} (run at ≥${settings.run_at_open}, stop below ${settings.stop_below_open})`,
    };
  }

  /** Writes system_settings 'ads.gap_rule.last' and appends 'ads.gap_rule.history' (last 120). */
  async recordGapRun(mode, now, evaluation, campaigns) {
    const at = now.toISOString();
    const record = {
      mode,
      at,
      window_start: evaluation.window_start,
      window_end: evaluation.window_end,
      days: evaluation.days,
      total_open: evaluation.total_open,
      total_limit: evaluation.total_limit,
      total_stops: evaluation.total_stops,
      decision: evaluation.decision,
      campaigns,
    };
    const prior = await db('system_settings').where({ key: GAP_HISTORY_KEY }).first();
    let history = [];
    try { history = JSON.parse(prior?.value || '[]'); } catch { history = []; }
    if (!Array.isArray(history)) history = [];
    history.push({ at, mode, total_open: evaluation.total_open, decision: evaluation.decision });
    history = history.slice(-GAP_HISTORY_MAX);
    const upsert = (key, value, description) => db('system_settings')
      .insert({ key, value, category: 'ads', description })
      .onConflict('key')
      .merge({ value, updated_at: now });
    await upsert(GAP_LAST_KEY, JSON.stringify(record), 'Latest ads gap-rule evaluation');
    await upsert(GAP_HISTORY_KEY, JSON.stringify(history), 'Recent ads gap-rule evaluations (last 120)');
  }

  calculateBudget(campaign, mode) {
    // $20 is the fallback ONLY for a NULL/blank/non-numeric base (legacy DB-only
    // campaign not yet backfilled). A real stored 0 stays 0 — writes reject a
    // non-positive base, so a genuine 0 never reaches a live campaign, and the
    // old `|| 20` collapsing 0→$20 can't silently spend money.
    const parsed = parseFloat(campaign.daily_budget_base);
    const base = Number.isFinite(parsed) ? parsed : 20;
    switch (mode) {
      case 'base': return base;
      case 'spent': return parseFloat(campaign.daily_budget_current || base); // freeze at current
      // 1% of base — never zero (pausing kills Quality Score). Cent-rounded
      // because ad_campaigns budget columns are decimal(10,2): a half-cent
      // value (base 30.50 → 0.305) would store as 0.31 and read back as
      // drift against the unrounded calculation forever.
      case 'stop': return Math.max(0.01, Math.round(base) / 100);
      default: return base;
    }
  }

  /**
   * Get capacity for an area on a given date.
   * Returns { booked, slots, utilizationPct, techs }.
   *
   * reporting=true uses the owner's unified 12-stop/day standard across all
   * scheduled workdays (including Sat/Sun for Adam's Wed-Sun schedule) for
   * heatmap and advisor reporting. Default reporting=false keeps live Google
   * Ads budget-push behavior unchanged so no weekend ad spend rises unasked.
   */
  async getCapacityForArea(area, dateStr, { reporting = false } = {}) {
    const targets = await db('ad_targets').first();
    const maxPerTech = reporting
      ? 12
      : parseInt(targets?.max_services_per_tech || 8, 10);

    // Count booked services for the date
    let query = db('scheduled_services')
      .where({ scheduled_date: dateStr })
      .whereNotIn('status', ['cancelled']);

    // Filter by area if not "general"
    if (area && area !== 'general') {
      // Join with customers to filter by city/area
      query = db('scheduled_services')
        .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
        .where({ 'scheduled_services.scheduled_date': dateStr })
        .whereNotIn('scheduled_services.status', ['cancelled'])
        .where(function () {
          this.where('customers.city', 'ilike', `%${area}%`)
            .orWhere('customers.address_line1', 'ilike', `%${area}%`);
        });
    }

    const booked = await query.count('* as count').first();
    const bookedCount = parseInt(booked?.count || 0);

    // Count techs available: reporting surfaces honor real tech workdays/absences;
    // live Google Ads budget pushes keep their existing gate-controlled count.
    const techCount = reporting
      ? await this.getTechCountForArea(area, dateStr, { workDays: true })
      : await this.getTechCountForArea(area, dateStr);
    const totalSlots = techCount * maxPerTech;

    let adjustedSlots = totalSlots;
    if (!reporting) {
      // Legacy live-push weekend caps preserved until live weekend ad spend is separately approved.
      const dayOfWeek = new Date(dateStr + 'T12:00:00').getDay();
      if (dayOfWeek === 6) adjustedSlots = techCount * 5;  // Saturday half-day
      if (dayOfWeek === 0) adjustedSlots = techCount * 2;  // Sunday minimal
    }

    const utilizationPct = adjustedSlots > 0 ? (bookedCount / adjustedSlots) * 100 : 100;

    return {
      booked: bookedCount,
      slots: adjustedSlots,
      totalSlots,
      utilizationPct: Math.min(utilizationPct, 100),
      techs: techCount,
      date: dateStr,
      area,
    };
  }

  async getTechCountForArea(_area, dateStr, { workDays = false } = {}) {
    // Capacity is driven by the real assignable-technician count (active AND
    // field-dispatchable — a prospective placeholder or an office-only account
    // can take no slot, so it adds no capacity). There is no per-area tech
    // roster in the data (one field crew covers the whole service area), so
    // every area uses the same live count — the old hardcoded {area: [names]}
    // map invented 2–3 phantom techs per zone and overstated capacity, holding
    // budgets at full base while the real schedule was full.
    //
    // With GATE_ADS_CAPACITY_WORK_DAYS on AND a date given, a technician counts
    // only on a date they are not absent and not off that weekday (the shared
    // absentTechDays helper; weekdays off only while GATE_TECH_WORK_DAYS is on
    // too). Gate off or no date = every assignable technician, as before.
    // workDays: true applies the same date filter whatever that gate says (the
    // gap rule must never count an absent technician's day as open time).
    const techs = await applyAssignable(db('technicians'));
    if (!dateStr || !(workDays || adsCapacityWorkDaysLive()) || !techs.length) return techs.length;
    const day = String(dateStr).slice(0, 10);
    const away = await absentTechDays(db, {
      dateFrom: day,
      dateTo: day,
      technicianIds: techs.map((t) => t.id),
    });
    return techs.filter((t) => !away.has(`${t.id}:${day}`)).length;
  }

  /**
   * Capacity for the next 14 ET days, starting today, plus the live campaigns
   * and the last 10 budget changes. One row ('all'): the whole schedule, which
   * is what the budget rule reads (getCapacityForArea('general')).
   * Every date and label comes from the ET date string, never a UTC weekday.
   */
  async getWeeklyHeatmap() {
    const now = new Date();
    const targets = await db('ad_targets').first();
    const thresholds = {
      green: parseFloat(targets?.capacity_green_max || 70),
      yellow: parseFloat(targets?.capacity_yellow_max || 85),
      orange: parseFloat(targets?.capacity_orange_max || 95),
    };

    const all = { days: [], weeklyBooked: 0, weeklySlots: 0, techs: 0, weeklyUtilization: 0 };
    for (let d = 0; d < 14; d++) {
      // addETDays anchors at noon UTC of the ET calendar day, so the labels stay on that day.
      const date = addETDays(now, d);
      const dateStr = etDateString(date);
      const cap = await this.getCapacityForArea('general', dateStr, { reporting: true });

      let colorZone;
      if (cap.utilizationPct <= thresholds.green) colorZone = 'green';
      else if (cap.utilizationPct <= thresholds.yellow) colorZone = 'yellow';
      else if (cap.utilizationPct <= thresholds.orange) colorZone = 'orange';
      else colorZone = 'red';

      all.days.push({
        date: dateStr,
        dayName: date.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' }),
        dayLabel: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' }),
        booked: cap.booked,
        slots: cap.slots,
        utilizationPct: Math.round(cap.utilizationPct),
        colorZone,
        isSunday: etParts(date).dayOfWeek === 0,
      });
      all.weeklyBooked += cap.booked;
      all.weeklySlots += cap.slots;
    }
    all.techs = await this.getTechCountForArea('all');
    all.weeklyUtilization = all.weeklySlots > 0
      ? Math.round((all.weeklyBooked / all.weeklySlots) * 100)
      : 0;

    const liveCampaigns = await db('ad_campaigns')
      .where({ status: 'active', platform: 'google_ads' })
      .orderBy('campaign_name')
      .select('id', 'campaign_name', 'budget_mode', 'daily_budget_current', 'daily_budget_base');

    // Each campaign's own latest change, by id: the global last-10 list below can
    // miss a quiet campaign, and campaign names are neither unique nor stable.
    const ids = liveCampaigns.map((c) => c.id);
    const latest = ids.length
      ? await db('ad_budget_log')
        .whereIn('campaign_id', ids)
        .distinctOn('campaign_id')
        .orderBy([{ column: 'campaign_id' }, { column: 'created_at', order: 'desc' }])
        .select(
          'campaign_id', 'created_at', 'previous_mode', 'new_mode', 'previous_budget', 'new_budget',
          'reason', 'trigger', 'google_ads_updated',
        )
      : [];
    const latestById = new Map(latest.map((row) => [String(row.campaign_id), row]));
    const campaigns = liveCampaigns.map((c) => ({ ...c, lastChange: latestById.get(String(c.id)) || null }));

    const recentChanges = await db('ad_budget_log as l')
      .join('ad_campaigns as c', 'c.id', 'l.campaign_id')
      .where('c.platform', 'google_ads')
      .orderBy('l.created_at', 'desc')
      .limit(10)
      .select(
        'l.campaign_id', 'l.created_at', 'l.campaign_name', 'l.previous_mode', 'l.new_mode',
        'l.previous_budget', 'l.new_budget', 'l.reason', 'l.trigger', 'l.google_ads_updated',
      );

    return { heatmap: { all }, thresholds, campaigns, recentChanges };
  }

  /**
   * Manually set a campaign's budget mode (from advisor "Apply" button).
   *
   * opts.requireLivePush: for callers that must never record an intent the
   * live campaign didn't take (the advisor apply). Runs the WHOLE change —
   * the row re-read, every guard, the Google push, and both local writes —
   * inside ONE transaction holding a FOR UPDATE lock on the campaign row, so
   * a concurrent mode/status transition (capacity cron, another admin) can't
   * slip between the guard and the mutation. A refused push throws
   * 'live_push_failed', an unrunnable one 'live_push_unavailable', both
   * BEFORE any local write; a persist failure after a successful push rolls
   * the transaction back (campaign write AND audit row together) and pushes
   * the prior live budget back ('live_push_rolled_back' /
   * 'live_push_ambiguous'). Unlinked campaigns keep DB-only intent.
   * opts.requireActive: reject ('campaign_inactive') unless status='active',
   * re-checked under the same lock.
   * opts.requireNoChangeSince: see setBudget.
   * opts.trigger: ad_budget_log.trigger attribution (default 'manual';
   * the advisor route passes 'advisor').
   */
  async setMode(campaignId, mode, reason = 'manual', opts = {}) {
    const {
      requireLivePush, requireActive, requireNoChangeSince = null, trigger = 'manual',
      hold, clearHold, allowSameModeReconcile = false, respectActiveHold = false, holdCheckDate = null,
      preventRaise, verifyReadback, forceLiveVerify, restoreCeilingDollars, expectedLiveBudgetDollars, routeFillStopAnchor, requireRouteLine, expectedStopAt,
    } = opts;
    reason = boundReason(reason);
    const holdOrClear = Boolean(hold || clearHold);
    const expectedHoldChecks = clearHold?.requireIneligibleRestore
      ? [['mode', clearHold.expectedMode], ['until', clearHold.expectedUntil]].filter(([, v]) => Boolean(v))
      : null;
    // `hold` (the owner's budget hold, saved as metadata.budget_hold) commits in
    // the SAME locked transaction as the mode change, so the 2-hour job can never
    // run between the two and undo the mode. `clearHold` atomically removes an
    // existing hold and records budget_hold_cleared in the same transaction when
    // releasing a throttled non-automated campaign back to base.
    const withHold = (campaign) => {
      if (hold) {
        return { metadata: JSON.stringify({ ...(parseJsonObject(campaign.metadata) || {}), budget_hold: hold }) };
      }
      if (clearHold) {
        const meta = parseJsonObject(campaign.metadata) || {};
        const { budget_hold: removed, ...rest } = meta;
        const nextMeta = removed
          ? { ...rest, budget_hold_cleared: { at: clearHold.at, by: clearHold.by || null, mode: removed.mode || null, until: removed.until || null } }
          : rest;
        return { metadata: JSON.stringify(nextMeta) };
      }
      return {};
    };
    // This operation's identity stamp on its audit row (lets the rollback —
    // and the no-push catch below — recognize a lost-COMMIT-ack as "actually
    // committed"). The rollback's supersession anchor is taken in-lock.
    const opId = randomUUID();
    // Now that setMode can mutate real Google Ads spend, an unknown mode
    // must be rejected up front — calculateBudget's default case would
    // silently price a typo as the full base budget AND persist the invalid
    // mode, which the capacity cron could then never match or reconcile.
    if (!['base', 'spent', 'stop'].includes(mode)) {
      throw new Error(`Invalid budget mode "${mode}" — must be base, spent, or stop`);
    }

    if (requireLivePush) {
      // Holding the row lock across the Google call is a deliberate tradeoff:
      // it serializes this row against the 2-hourly cron and other admin
      // writes for the duration of one API call, which is what makes the
      // guard→push→persist sequence actually atomic. Scale here is one admin
      // and a slow cron — contention is not a concern.
      let pushedCampaign = null;
      let pendingResult = null;
      try {
        return await db.transaction(async (trx) => {
          const campaign = await trx('ad_campaigns').where({ id: campaignId }).forUpdate().first();
          // Supersession anchor: taken AFTER the row lock is held, so writers
          // this operation serialized behind (already reflected in the locked
          // snapshot) can never read as "newer" in the rollback's audit check.
          const lockAcquiredAt = new Date();
          if (!campaign) throw new Error('Campaign not found');
          const eligible = isCapacityEligibleCampaign(campaign);
          assertLockedModeEligible(campaign, { requireActive, hold, eligible, requireRouteLine, expectedStopAt });
          if (expectedHoldChecks) {
            // Re-verify the hold, eligibility, and audit-log throttle ownership on the LOCKED row:
            // restore 'base' ONLY when this exact hold still stands and caused the current 'stop'
            // throttle (no newer manual/advisor/auto change superseded it). Otherwise clear only
            // metadata.budget_hold without pushing ad spend to Google.
            const lockedHold = parseJsonObject(parseJsonObject(campaign.metadata)?.budget_hold);
            const sameHold = Boolean(lockedHold) && expectedHoldChecks.every(([k, expected]) => lockedHold[k] === expected);
            const noopResult = {
              campaign: campaign.campaign_name,
              previousMode: campaign.budget_mode,
              newMode: campaign.budget_mode,
              newBudget: Number(campaign.daily_budget_current),
              googleAdsUpdated: false,
              livePushAttempted: false,
              noop: true,
            };
            if (!sameHold) return noopResult;
            if (eligible || mode === 'stop' || !(await holdCausedCurrentThrottle(trx, campaign, lockedHold))) {
              await trx('ad_campaigns').where({ id: campaignId }).update({
                ...withHold(campaign),
                updated_at: new Date(),
              });
              return noopResult;
            }
          }
          await assertNoChangeSince(trx, campaign, requireNoChangeSince);
          // Under the lock: two concurrent applies of the same rec both pass
          // the route's unlocked no-op check; the loser must not re-push the
          // already-current mode and count a second "applied" change.
          // A hold always takes the guarded path below, even when the campaign is
          // already in the held mode: a recorded mode or amount never proves what
          // Google runs, so a linked campaign is always pushed the held amount.
          const newBudget = cappedModeBudget(this.calculateBudget(campaign, mode), mode, restoreCeilingDollars, campaign.metadata);
          const guardSkip = lockedModeGuardResult(campaign, mode, newBudget, { holdOrClear, allowSameModeReconcile, respectActiveHold, holdCheckDate, preventRaise, forceLiveVerify });
          if (guardSkip) return guardSkip;
          assertBudgetWithinCap(newBudget, campaign.campaign_name);
          const livePush = await runLinkedModePush(campaign, mode, newBudget, { lockAcquiredAt, opId, preventRaise, verifyReadback, expectedLiveBudgetDollars });
          const { linked, googleAdsUpdated, appliedBudget, previousDailyBudget } = livePush;
          pushedCampaign = livePush.pushedCampaign;
          const verifyNoop = liveVerifyNoopResult(campaign, mode, appliedBudget, { forceLiveVerify, googleAdsUpdated, holdOrClear, linked, routeFillStopAnchor });
          if (verifyNoop) return { ...verifyNoop, previousDailyBudget };

          // Wall-clock stamps (not trx.fn.now(), which is transaction-START
          // time): the sync's freshness fence and the rollback's supersession
          // window both compare these against timestamps captured mid-flight,
          // so a slow writer must stamp when its write actually happens.
          await trx('ad_campaigns').where({ id: campaignId }).update({
            budget_mode: mode,
            daily_budget_current: appliedBudget,
            ...mergeModeMetadata(campaign, withHold(campaign), mode, appliedBudget, previousDailyBudget, routeFillStopAnchor, hold, googleAdsUpdated),
            updated_at: new Date(),
          });
          await trx('ad_budget_log').insert({
            campaign_id: campaignId,
            campaign_name: campaign.campaign_name,
            previous_mode: campaign.budget_mode,
            new_mode: mode,
            previous_budget: campaign.daily_budget_current,
            new_budget: appliedBudget,
            reason,
            trigger,
            op_id: opId,
            google_ads_updated: googleAdsUpdated,
            created_at: new Date(),
          });

          pendingResult = { campaign: campaign.campaign_name, previousMode: campaign.budget_mode, newMode: mode, newBudget: appliedBudget, previousDailyBudget, googleAdsUpdated, livePushAttempted: linked };
          return pendingResult;
        });
      } catch (err) {
        // Every guard throws BEFORE pushedCampaign is set, so any rejection
        // after it (persist or COMMIT) gets compensating rollback; an unlinked
        // lost-COMMIT-ack is recovered via ownOpCommitted.
        return recoverSetModeFailure(this, err, pushedCampaign, pendingResult, opId);
      }
    }
    // A hold or clearHold is saved only by the live-push path above, never dropped here.
    if (holdOrClear) throw new Error('A budget hold change can only be saved with requireLivePush.');

    // Legacy (manual route) path: DB-first with a best-effort push, but now
    // inside the SAME row-locked transaction the advisor apply and the cron
    // hold — a direct edit overlapping an advisor apply serializes instead of
    // committing its Google call and DB write in opposite orders. Semantics
    // are otherwise unchanged: the write commits even when the push fails
    // (googleAdsUpdated reports the outcome; the gate-on reconcile converges
    // Google later), so a thrown push is swallowed into googleAdsUpdated:false.
    // Because the push now runs BEFORE the COMMIT, a commit failure after an
    // accepted push gets the same compensating rollback the advisor path uses
    // (previously the write was already committed, so there was no divergence).
    let manualPushed = null;
    let pendingResult = null;
    try {
    return await db.transaction(async (trx) => {
      const campaign = await trx('ad_campaigns').where({ id: campaignId }).forUpdate().first();
      const lockAcquiredAt = new Date(); // supersession anchor — see requireLivePush path
      if (!campaign) throw new Error('Campaign not found');
      // Source-level guard so EVERY caller is covered: only Google campaigns
      // are remotely controllable here — never mutate a read-only Meta row's
      // local budget/mode (it would drift from Ads Manager).
      if (campaign.platform !== 'google_ads') {
        throw new Error(`Budget control is not supported for ${campaign.platform} campaigns (managed in Ads Manager)`);
      }

      const newBudget = this.calculateBudget(campaign, mode);
      assertBudgetWithinCap(newBudget, campaign.campaign_name);

      await trx('ad_campaigns').where({ id: campaignId }).update({
        budget_mode: mode,
        daily_budget_current: newBudget,
        ...mergeModeMetadata(campaign, {}, mode, newBudget, null, null, null),
        updated_at: new Date(),
      });

      // Human-initiated, so not gated by adsBudgetLivePush — that gate covers
      // only the autonomous cron. NULL daily_budget_base skips the push like
      // the cron does: calculateBudget's $20 fallback must never reach a real
      // campaign. The push runs BEFORE the audit insert so the row records
      // whether Google actually changed (google_ads_updated is what the
      // rollback's supersession proof keys on).
      let googleAdsUpdated = false;
      let livePushAttempted = false;
      let pushed = null;
      if (campaign.platform_campaign_id && campaign.daily_budget_base != null && getGoogleAds().isConfigured()) {
        livePushAttempted = true;
        try {
          pushed = await getGoogleAds().updateBudget(campaign.platform_campaign_id, newBudget);
          googleAdsUpdated = !!pushed;
        } catch { googleAdsUpdated = false; }
        if (googleAdsUpdated) {
          manualPushed = {
            campaign,
            attempted: newBudget,
            startedAt: lockAcquiredAt,
            opId,
            preLive: pushed?.previousDailyBudget ?? null,
            successResult: { campaign: campaign.campaign_name, previousMode: campaign.budget_mode, newMode: mode, newBudget, googleAdsUpdated: true, livePushAttempted: true },
          };
        }
      }

      await trx('ad_budget_log').insert({
        campaign_id: campaignId,
        campaign_name: campaign.campaign_name,
        previous_mode: campaign.budget_mode,
        new_mode: mode,
        previous_budget: campaign.daily_budget_current,
        new_budget: newBudget,
        reason,
        trigger,
        op_id: opId,
        google_ads_updated: googleAdsUpdated,
        created_at: new Date(),
      });

      pendingResult = { campaign: campaign.campaign_name, previousMode: campaign.budget_mode, newMode: mode, newBudget, googleAdsUpdated, livePushAttempted };
      return pendingResult;
    });
    } catch (err) {
      return recoverSetModeFailure(this, err, manualPushed, pendingResult, opId);
    }
  }

  /** Verified emergency pause for route-fill safety guards; overrides holds and never re-enables Google on error. */
  async pauseCampaignEmergency(campaignId, reason = 'emergency_stop', { trigger = 'auto' } = {}) {
    const opId = randomUUID();
    let googlePaused = false;
    let pendingResult = null;
    try {
      return await db.transaction(async (trx) => {
        const campaign = await trx('ad_campaigns').where({ id: campaignId }).forUpdate().first();
        assertEmergencyPauseEligible(campaign);
        if (campaign.status === 'removed' || campaign.status === 'ended') {
          return { campaign: campaign.campaign_name, previousStatus: campaign.status, status: campaign.status, googleAdsUpdated: false, verified: true, noop: true };
        }
        if (!getGoogleAds().isConfigured()) {
          throw Object.assign(new Error(`Google Ads API not configured — cannot pause "${campaign.campaign_name}".`), { code: 'live_push_unavailable' });
        }
        const paused = await getGoogleAds().pauseCampaign(campaign.platform_campaign_id, { verifyReadback: true });
        if (!paused || !paused.success) {
          throw Object.assign(new Error(`Google Ads failed to verify pause for "${campaign.campaign_name}".`), { code: paused?.readbackFailed ? 'live_pause_readback_failed' : 'live_pause_failed', mutated: Boolean(paused?.mutated) });
        }
        googlePaused = !paused.noop;
        const nextStatus = paused.status || 'paused';
        if (paused.noop && campaign.status === nextStatus) {
          return { campaign: campaign.campaign_name, previousStatus: campaign.status, status: nextStatus, googleAdsUpdated: false, verified: true, noop: true };
        }
        await trx('ad_campaigns').where({ id: campaignId }).update({ status: nextStatus, updated_at: new Date() });
        await trx('ad_budget_log').insert({
          campaign_id: campaignId, campaign_name: campaign.campaign_name,
          previous_mode: campaign.budget_mode, new_mode: 'paused',
          previous_budget: campaign.daily_budget_current, new_budget: campaign.daily_budget_current,
          reason: boundReason(reason), trigger, op_id: opId, google_ads_updated: googlePaused, created_at: new Date(),
        });
        pendingResult = { campaign: campaign.campaign_name, previousStatus: campaign.status, status: nextStatus, googleAdsUpdated: googlePaused, verified: true, noop: false };
        return pendingResult;
      });
    } catch (err) {
      if (pendingResult && await this.ownOpCommitted(opId)) return pendingResult;
      if (googlePaused) {
        logger.error(`[budget-manager] emergency pause persist failed after Google paused ${campaignId} (${err.message}) — leaving PAUSED`);
        throw Object.assign(new Error('Google paused campaign but local recording failed — leaving Google PAUSED.'), { code: 'live_pause_persist_failed', googlePaused: true });
      }
      throw err;
    }
  }

  /**
   * Lost-COMMIT-acknowledgement probe for writers whose transaction had NO
   * live push (unlinked campaign, or a best-effort manual write whose push
   * was refused/unavailable): if our own audit row (op_id) is durable, the
   * COMMIT landed and the local change succeeded — the caller returns its
   * success result instead of rethrowing a false failure (whose retry would
   * then 422 on the locked no-op guard).
   */
  async ownOpCommitted(opId) {
    if (!opId) return false;
    try {
      return Boolean(await db('ad_budget_log').where({ op_id: opId }).first());
    } catch {
      return false; // can't verify → keep the original error
    }
  }

  /**
   * A requireLivePush caller's DB write failed AFTER Google accepted the
   * push. Try a compensating push restoring the prior live budget so "not
   * applied" stays true; report honestly either way. The local rows still
   * hold the OLD state, so the budget reconcile converges Google back to it
   * even in the ambiguous case.
   *
   * lockAcquiredAt anchors the newer-writer check at the moment the failed
   * operation acquired its row lock — anything the operation serialized
   * BEHIND is already reflected in its snapshot and judged by the snapshot
   * comparisons below; only writers that queued AFTER it can be "newer".
   * preLiveBudget is the live amount Google reported immediately before the
   * failed push (from updateBudget's pre-mutation read) — the restore target
   * when the snapshot's daily_budget_current is stale (e.g. a prior manual
   * write whose push failed recorded intent Google never ran).
   */
  async rollbackAfterLivePush(campaign, persistErr, attemptedLiveBudget = null, lockAcquiredAt = null, opId = null, preLiveBudget = null) {
    const previousLive = Number(campaign.daily_budget_current);
    // Prefer what Google actually ran pre-push over the local record of it.
    const preLive = Number(preLiveBudget);
    const restoreAmount = Number.isFinite(preLive) && preLive > 0 ? preLive : previousLive;
    // 'restored' — we pushed the prior live budget back; nothing changed.
    // 'superseded' — a writer queued behind our failed apply committed (and
    //   pushed) a NEWER state after our rollback released the lock; restoring
    //   the old amount would clobber it on Google while the DB records the
    //   newer change, so we leave the newer state alone. Our apply still
    //   persisted nothing.
    // 'ambiguous' — we couldn't safely determine/restore.
    let outcome = 'ambiguous';
    try {
      const canRestore = Number.isFinite(restoreAmount) && restoreAmount > 0;
      if (opId || canRestore) {
        await db.transaction(async (trx) => {
          // Reacquire the row lock and verify the row still matches our
          // pre-apply snapshot before touching Google.
          const row = await trx('ad_campaigns').where({ id: campaign.id }).forUpdate().first();
          const centsEq = (a, b) => Math.round(Number(a) * 100) === Math.round(Number(b) * 100);
          const sameMode = row && String(row.budget_mode ?? '') === String(campaign.budget_mode ?? '');
          // Lost-COMMIT-acknowledgement check: if OUR OWN audit row (op_id)
          // exists, the transaction actually committed and every local write
          // is durable — the apply SUCCEEDED and needs no compensation. The
          // caller converts 'apply_committed' back into its success result.
          // Runs regardless of canRestore: a durable commit is a durable
          // commit even when there's no prior amount to restore.
          if (opId) {
            const ownRow = await trx('ad_budget_log').where({ op_id: opId }).first();
            if (ownRow) {
              outcome = 'committed';
              return;
            }
          }
          if (!canRestore) return; // nothing safe to compare/restore against → ambiguous
          // Authoritative supersession signal: every REAL writer (advisor,
          // cron, manual routes) inserts an ad_budget_log row inside its own
          // transaction; the Google sync never does. Audit rows are stamped
          // with wall-clock insert time (not transaction start), so a writer
          // that queued behind this operation's lock always compares AFTER
          // lockAcquiredAt. Supersession requires PROOF the newer writer
          // changed Google (google_ads_updated) — a best-effort write that
          // only recorded local intent left Google at OUR failed amount, so
          // it must not suppress the compensating restore.
          let newerProvenWriter = false;
          let newerLocalOnlyWriter = false;
          if (lockAcquiredAt) {
            const newerAudits = await trx('ad_budget_log')
              .where({ campaign_id: campaign.id })
              .where('created_at', '>=', lockAcquiredAt)
              .where(function notOwnOp() {
                this.whereNull('op_id');
                if (opId) this.orWhereNot({ op_id: opId });
              })
              .select('google_ads_updated');
            newerProvenWriter = newerAudits.some(r => r.google_ads_updated === true);
            newerLocalOnlyWriter = !newerProvenWriter && newerAudits.length > 0;
          }
          const snapshotBaseNull = campaign.daily_budget_base == null;
          // Sync-mirror signature: mode untouched, current == exactly what we
          // pushed, and the base either unchanged (sync never writes base for
          // rows that have one) or — for a null-base snapshot — mirrored to
          // the same pushed amount (google-ads sync writes base only when the
          // stored base was null).
          const mirrored = sameMode && attemptedLiveBudget != null
            && centsEq(row?.daily_budget_current, attemptedLiveBudget)
            && (snapshotBaseNull
              ? centsEq(row?.daily_budget_base, attemptedLiveBudget)
              : centsEq(row?.daily_budget_base, campaign.daily_budget_base));
          if (newerProvenWriter) {
            outcome = 'superseded';
          } else if (sameMode && centsEq(row.daily_budget_current, previousLive)) {
            const pushed = await getGoogleAds().updateBudget(campaign.platform_campaign_id, restoreAmount);
            if (pushed) {
              // Touch the row inside the lock: a daily sync that FETCHED
              // Google before this restore but is queued on the lock would
              // otherwise land its stale (pre-restore) observation — the
              // sync skips rows whose updated_at moved after its fetch began.
              // If the pre-push live amount differed from the recorded
              // current (stale local record), record what Google now runs —
              // daily_budget_current is ground truth.
              await trx('ad_campaigns').where({ id: campaign.id }).update({
                updated_at: new Date(),
                ...(centsEq(restoreAmount, previousLive) ? {} : { daily_budget_current: restoreAmount }),
              });
              outcome = 'restored';
            }
          } else if (mirrored) {
            // Restore Google AND the mirrored columns, or the failed budget
            // stays live with local state agreeing with it (a mirrored
            // null-base snapshot also gets its base cleared back to null so
            // the failed amount never becomes the canonical base).
            const pushed = await getGoogleAds().updateBudget(campaign.platform_campaign_id, restoreAmount);
            if (pushed) {
              await trx('ad_campaigns').where({ id: campaign.id }).update({
                daily_budget_current: restoreAmount,
                updated_at: new Date(),
                ...(snapshotBaseNull ? { daily_budget_base: null } : {}),
              });
              outcome = 'restored';
            }
          } else if (newerLocalOnlyWriter) {
            // A writer queued behind our failed apply committed a LOCAL
            // change but has no proof it changed Google (refused/skipped
            // push) — Google still runs OUR failed amount. Restore Google to
            // the pre-push live budget and leave the newer local intent
            // alone (the gate-on reconcile converges Google toward it);
            // bump updated_at so a queued sync can't land its pre-restore
            // observation over that intent.
            const pushed = await getGoogleAds().updateBudget(campaign.platform_campaign_id, restoreAmount);
            if (pushed) {
              await trx('ad_campaigns').where({ id: campaign.id }).update({ updated_at: new Date() });
              outcome = 'restored';
            }
          } else {
            // Row changed with no audit row at all: the only auditless writer
            // is the Google sync, so it landed a live observation that isn't
            // a mirror of our push — an external (Ads Manager) change owns
            // the live budget. Don't clobber it.
            outcome = 'superseded';
          }
        });
      }
    } catch { outcome = 'ambiguous'; }
    if (outcome === 'committed') {
      // Not a failure at all — the COMMIT landed but its acknowledgement was
      // lost. Callers return their success result.
      logger.warn(`[budget-manager] COMMIT ack lost for ${campaign.id} (${persistErr.message}) but the change is durable — treating as applied`);
      const committedErr = new Error('The change committed (acknowledgement was lost in transit).');
      committedErr.code = 'apply_committed';
      return committedErr;
    }
    logger.error(`[budget-manager] persist failed after live push for ${campaign.id} (${persistErr.message}); live rollback: ${outcome}`);
    // The reconcile promise is only true while the adsBudgetLivePush gate is
    // ON — with it off, no cron run converges Google back, and the daily sync
    // would mirror the unintended live amount instead. Say so, loudly.
    const reconcileActive = isEnabled('adsBudgetLivePush');
    const messages = {
      restored: 'Recording the change failed after Google accepted it — the live budget was rolled back and nothing was changed. Try again.',
      superseded: 'This apply failed to record and was not applied — a newer budget change committed in the meantime and owns the live budget; nothing from this apply persisted.',
      ambiguous: `Google accepted the change but recording it locally failed, and the rollback push could not safely run — the live campaign may be running the new amount. Local records still hold the previous state. ${reconcileActive
        ? 'This corrects after the next daily Google Ads sync exposes the drift (up to ~24h) — the 2-hourly reconcile cannot see it until then, so check the campaign in Google Ads now if it matters today.'
        : 'Automatic budget reconciliation is currently OFF (GATE_ADS_BUDGET_LIVE_PUSH), so this will NOT self-heal — fix the budget in Google Ads or the campaign editor now.'}`,
    };
    const err = new Error(messages[outcome]);
    err.code = outcome === 'ambiguous' ? 'live_push_ambiguous' : 'live_push_rolled_back';
    return err;
  }

  /**
   * Manually update a campaign's base daily budget.
   *
   * opts.requireLivePush: same contract as setMode — on a LINKED campaign a
   * refused or unrunnable push throws ('live_push_failed' /
   * 'live_push_unavailable') BEFORE the new base is persisted, so a failed
   * apply leaves no local intent for the reconcile cron to re-push later;
   * a post-push persist failure rolls the live budget back (or reports
   * 'live_push_ambiguous').
   * opts.requireBaseMode: reject ('mode_conflict') unless the row — re-read
   * under the transaction's FOR UPDATE lock — is still in base mode, so a
   * concurrent mode change can't slip between the guard and the push.
   * opts.requireActive: reject ('campaign_inactive') unless status='active',
   * checked under the same lock.
   * opts.requireBoundFactor: reject ('budget_out_of_bounds' /
   * 'budget_unbounded' / 'budget_noop') unless the amount is within this
   * factor of the LOCKED row's base (falling back to current) and actually
   * changes something — the caller's unlocked pre-checks can be raced by a
   * concurrent base edit or a duplicate apply.
   * opts.requireNoChangeSince: reject ('recent_change') if ad_budget_log
   * holds a change to this campaign at or after this Date, checked under the
   * row lock (the advisor's 7-day no-repeat/no-reversal rule).
   * opts.trigger: ad_budget_log.trigger attribution (default 'manual').
   */
  async setBudget(campaignId, newBaseBudget, reason = 'manual', { requireLivePush = false, requireBaseMode = false, requireActive = false, requireBoundFactor = null, requireDirection = null, requireNoChangeSince = null, trigger = 'manual' } = {}) {
    reason = boundReason(reason);
    const opId = randomUUID(); // audit-row identity; supersession anchor is taken in-lock
    // Validate the amount up front — a non-positive / NaN / non-finite base would
    // be written locally and pushed to Google as garbage micros (or, at 0,
    // collapse to the $20 fallback), and the 2-hourly reconcile would keep
    // re-pushing it. A daily budget must be strictly positive; use mode 'stop'
    // to throttle. parseFloat is deliberately avoided so '50junk' is rejected.
    let base = typeof newBaseBudget === 'number'
      ? newBaseBudget
      : (typeof newBaseBudget === 'string' && newBaseBudget.trim() !== '' ? Number(newBaseBudget) : NaN);
    if (!Number.isFinite(base) || base <= 0) {
      throw new Error(`Invalid budget "${newBaseBudget}" — must be a number > 0`);
    }
    // Cap at the storable maximum BEFORE the Google push, so an over-large value
    // can't change the live campaign and then fail the decimal(10,2) DB write.
    if (base > MAX_DAILY_BUDGET) {
      throw Object.assign(new Error(`Budget ${base} exceeds the maximum of ${MAX_DAILY_BUDGET}`), { code: 'budget_cap_exceeded' });
    }
    // Round to cents so Google receives EXACTLY what the decimal(10,2) columns
    // store — a value like 50.001 would otherwise push exact micros to Google
    // while the DB rounds to 50.00, re-creating the live/local drift this path
    // is meant to prevent.
    base = Math.round(base * 100) / 100;
    // Re-check after rounding: a sub-cent input like 0.004 passes the > 0 check
    // above but rounds to 0, which would push an invalid $0 to Google / persist a
    // 0 base. The minimum daily budget is one cent.
    if (base <= 0) {
      throw new Error(`Invalid budget "${newBaseBudget}" — rounds to $0; the minimum is $0.01`);
    }

    if (requireLivePush) {
      // Same locked-transaction shape as setMode: the FOR UPDATE re-read
      // makes the base-mode and active-status guards atomic with the push
      // and persist (a concurrent cron/admin transition can't slip between
      // them), and transaction atomicity keeps the campaign write and audit
      // row together — a failed insert rolls both back before the
      // compensating Google rollback runs.
      let pushedCampaign = null;
      let pendingResult = null;
      try {
        return await db.transaction(async (trx) => {
          const campaign = await trx('ad_campaigns').where({ id: campaignId }).forUpdate().first();
          const lockAcquiredAt = new Date(); // supersession anchor — see setMode
          if (!campaign) throw new Error('Campaign not found');
          if (campaign.platform !== 'google_ads') {
            throw new Error(`Budget control is not supported for ${campaign.platform} campaigns (managed in Ads Manager)`);
          }
          if (requireActive && campaign.status !== 'active') {
            const err = new Error(`"${campaign.campaign_name}" is ${campaign.status || 'not active'} — advisor changes only apply to active campaigns.`);
            err.code = 'campaign_inactive';
            throw err;
          }
          await assertNoChangeSince(trx, campaign, requireNoChangeSince);
          // Under the lock, so a mode transition can no longer race this
          // check: a throttled campaign must not take a raw-target push the
          // caller would report as the live daily budget.
          if (requireBaseMode && campaign.budget_mode && campaign.budget_mode !== 'base') {
            const err = new Error(`"${campaign.campaign_name}" switched to "${campaign.budget_mode}" mode — the new daily budget wouldn't take effect, so nothing was changed.`);
            err.code = 'mode_conflict';
            throw err;
          }
          // Bound + no-op re-checked against the LOCKED row: the caller's
          // pre-checks read an unlocked snapshot, so a concurrent base edit
          // could turn an in-bounds amount into a wild jump, and a duplicate
          // apply from a second tab could re-push an already-current budget.
          if (requireBoundFactor) {
            const lockedBase = Number(campaign.daily_budget_base);
            const boundRef = Number.isFinite(lockedBase) && lockedBase > 0 ? lockedBase : Number(campaign.daily_budget_current);
            if (!(boundRef > 0)) {
              const err = new Error(`"${campaign.campaign_name}" has no recorded daily budget to sanity-check the amount against — set the budget manually in the campaign editor.`);
              err.code = 'budget_unbounded';
              throw err;
            }
            if (base > boundRef * requireBoundFactor || base < boundRef / requireBoundFactor) {
              const err = new Error(`Refusing a budget change from $${boundRef}/day to $${base}/day (more than a ${requireBoundFactor}× move) — if that's really intended, set it in the campaign's budget editor.`);
              err.code = 'budget_out_of_bounds';
              throw err;
            }
            if (base === lockedBase && base === Number(campaign.daily_budget_current)) {
              const err = new Error(`"${campaign.campaign_name}" is already at $${base}/day — nothing to apply.`);
              err.code = 'budget_noop';
              throw err;
            }
          }
          if (requireDirection) {
            const dirErr = checkBudgetDirection(requireDirection, base, {
              baseBudget: Number(campaign.daily_budget_base),
              currentBudget: Number(campaign.daily_budget_current),
            });
            if (dirErr) {
              const err = new Error(dirErr);
              err.code = 'budget_direction_invalid';
              throw err;
            }
          }

          const effectiveBudget = this.calculateBudget({ ...campaign, daily_budget_base: base }, campaign.budget_mode);
          assertBudgetWithinCap(effectiveBudget, campaign.campaign_name);
          const linked = Boolean(campaign.platform_campaign_id);
          let googleAdsUpdated = false;
          if (linked) {
            if (!getGoogleAds().isConfigured()) {
              const err = new Error(`"${campaign.campaign_name}" is linked to a live Google Ads campaign, but the live push can't run (Google Ads API not configured) — nothing was changed.`);
              err.code = 'live_push_unavailable';
              throw err;
            }
            const pushed = requireDirection
              ? await getGoogleAds().updateBudget(campaign.platform_campaign_id, effectiveBudget, { requireDirection })
              : await getGoogleAds().updateBudget(campaign.platform_campaign_id, effectiveBudget);
            googleAdsUpdated = !!pushed;
            if (!googleAdsUpdated) {
              const err = new Error(`Google Ads refused the budget update for "${campaign.campaign_name}" — nothing was changed. Check the campaign in Google Ads (shared budgets can't be updated from here).`);
              err.code = 'live_push_failed';
              throw err;
            }
            pushedCampaign = {
              campaign,
              attempted: effectiveBudget,
              startedAt: lockAcquiredAt,
              opId,
              preLive: pushed?.previousDailyBudget ?? null,
              successResult: { campaign: campaign.campaign_name, previousBudget: campaign.daily_budget_base, newBudget: base, effectiveBudget, googleAdsUpdated: true, livePushAttempted: true },
            };
          }

          await trx('ad_campaigns').where({ id: campaignId }).update({
            daily_budget_base: base,
            daily_budget_current: effectiveBudget,
            updated_at: new Date(),
          });
          await trx('ad_budget_log').insert({
            campaign_id: campaignId,
            campaign_name: campaign.campaign_name,
            previous_mode: campaign.budget_mode,
            new_mode: campaign.budget_mode,
            previous_budget: campaign.daily_budget_base,
            new_budget: base,
            reason,
            trigger,
            op_id: opId,
            google_ads_updated: googleAdsUpdated,
            created_at: new Date(),
          });

          pendingResult = {
            campaign: campaign.campaign_name,
            previousBudget: campaign.daily_budget_base,
            newBudget: base,
            effectiveBudget,
            googleAdsUpdated,
            livePushAttempted: linked,
          };
          return pendingResult;
        });
      } catch (err) {
        // Guards all throw before pushedCampaign is set — any later rejection
        // (persist statements or the COMMIT itself) is a post-push local
        // failure and takes the compensating rollback.
        if (pushedCampaign) {
          const recovery = await this.rollbackAfterLivePush(pushedCampaign.campaign, err, pushedCampaign.attempted, pushedCampaign.startedAt, pushedCampaign.opId, pushedCampaign.preLive);
          if (recovery.code === 'apply_committed') return pushedCampaign.successResult;
          throw recovery;
        }
        // Unlinked campaign (no live push): a lost COMMIT ack still means the
        // local change is durable if our own audit row exists.
        if (pendingResult && await this.ownOpCommitted(opId)) return pendingResult;
        throw err;
      }
    }

    // Legacy (manual route) path: push-first as before, but inside the SAME
    // row-locked transaction as the advisor apply and the cron so overlapping
    // writers serialize instead of interleaving their Google calls and DB
    // writes in opposite orders. Semantics unchanged: a refused push still
    // records the new base with the prior current. Because the push precedes
    // the COMMIT, a post-push local failure gets the same compensating
    // rollback the other writers use.
    let manualPushed = null;
    let pendingResult = null;
    try {
    return await db.transaction(async (trx) => {
      const campaign = await trx('ad_campaigns').where({ id: campaignId }).forUpdate().first();
      const lockAcquiredAt = new Date(); // supersession anchor — see setMode
      if (!campaign) throw new Error('Campaign not found');
      if (campaign.platform !== 'google_ads') {
        throw new Error(`Budget control is not supported for ${campaign.platform} campaigns (managed in Ads Manager)`);
      }

      // What Google should actually run given the campaign's CURRENT mode: editing
      // the base while a campaign is throttled ('stop') or frozen ('spent') must
      // NOT blast the raw new base live — push the mode-derived amount, exactly
      // like setMode and the capacity cron. In 'base' mode this is the new base
      // itself; 'spent' stays frozen at daily_budget_current; 'stop' recomputes 1%.
      const effectiveBudget = this.calculateBudget({ ...campaign, daily_budget_base: base }, campaign.budget_mode);
      assertBudgetWithinCap(effectiveBudget, campaign.campaign_name);

      // Push FIRST so daily_budget_current only ever records a budget Google is
      // actually running: if Google rejects the change (shared budget, API error)
      // we keep the prior current, so a requested decrease can't leave local state
      // claiming the lower budget is live while Google keeps overspending. An
      // unlinked/unconfigured campaign has no live counterpart, so its current
      // advances to the intended amount (DB-only intent tracking).
      let googleAdsUpdated = false;
      let pushAttempted = false;
      if (campaign.platform_campaign_id && getGoogleAds().isConfigured()) {
        pushAttempted = true;
        const pushed = await getGoogleAds().updateBudget(campaign.platform_campaign_id, effectiveBudget);
        googleAdsUpdated = !!pushed;
        if (googleAdsUpdated) {
          manualPushed = {
            campaign,
            attempted: effectiveBudget,
            startedAt: lockAcquiredAt,
            opId,
            preLive: pushed?.previousDailyBudget ?? null,
            successResult: { campaign: campaign.campaign_name, previousBudget: campaign.daily_budget_base, newBudget: base, effectiveBudget, googleAdsUpdated: true, livePushAttempted: true },
          };
        }
      }
      const newCurrent = (pushAttempted && !googleAdsUpdated)
        ? campaign.daily_budget_current   // push failed → Google still runs the old amount
        : effectiveBudget;

      await trx('ad_campaigns').where({ id: campaignId }).update({
        daily_budget_base: base,
        daily_budget_current: newCurrent,
        updated_at: new Date(),
      });

      await trx('ad_budget_log').insert({
        campaign_id: campaignId,
        campaign_name: campaign.campaign_name,
        previous_mode: campaign.budget_mode,
        new_mode: campaign.budget_mode,
        previous_budget: campaign.daily_budget_base,
        new_budget: base,
        reason,
        trigger,
        op_id: opId,
        google_ads_updated: googleAdsUpdated,
        created_at: new Date(),
      });

      pendingResult = {
        campaign: campaign.campaign_name,
        previousBudget: campaign.daily_budget_base,
        newBudget: base,
        effectiveBudget,
        googleAdsUpdated,
        livePushAttempted: pushAttempted,
      };
      return pendingResult;
    });
    } catch (err) {
      if (manualPushed) {
        const recovery = await this.rollbackAfterLivePush(manualPushed.campaign, err, manualPushed.attempted, manualPushed.startedAt, manualPushed.opId, manualPushed.preLive);
        if (recovery.code === 'apply_committed') return manualPushed.successResult;
        throw recovery;
      }
      // No accepted push (refused/unconfigured/unlinked): a lost COMMIT ack
      // still means the local change is durable if our own audit row exists.
      if (pendingResult && await this.ownOpCommitted(opId)) return pendingResult;
      throw err;
    }
  }
}

module.exports = new BudgetManager();
module.exports.MAX_DAILY_BUDGET = MAX_DAILY_BUDGET;
module.exports.GAP_RULE_DEFAULTS = GAP_RULE_DEFAULTS;
module.exports.GAP_LAST_KEY = GAP_LAST_KEY;
module.exports.normalizeGapSettings = normalizeGapSettings;
module.exports.validateGapSettingsPatch = validateGapSettingsPatch;
module.exports.gapBand = gapBand;
module.exports.decideGapMode = decideGapMode;
module.exports.activeBudgetHold = activeBudgetHold;
module.exports.isCapacityEligibleCampaign = isCapacityEligibleCampaign;
module.exports.isBrandedSearchCampaign = isBrandedSearchCampaign;
module.exports.etDateWeekday = etDateWeekday;
module.exports.soldDay = soldDay;
