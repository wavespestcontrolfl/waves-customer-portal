/**
 * Pure autonomous Route Fill decision engine, strict read-only Google Ads drift checks,
 * and restore-ceiling state transitions (owner 2026-12-20 "build auto").
 */
const { etDateString, etParts } = require('../../utils/datetime-et');

const STATE_KEY = 'ads.route_fill.state';
const EXPECTED_CORE_ZIP_COUNT = 32;
const STOP_OPEN_STOPS_THRESHOLD = 4;
const RUN_OPEN_STOPS_THRESHOLD = 12;
const DAYTIME_MIN_HOUR_ET = 6;
const DAYTIME_MAX_HOUR_ET = 19;
const CONFIRM_MIN_GAP_MS = 45 * 60 * 1000;
const CONFIRM_MAX_GAP_MS = 4 * 60 * 60 * 1000;
const STOP_HOLD_MIN_MS = 24 * 60 * 60 * 1000;
const CPC_CAPS_BY_LINE = Object.freeze({ pest: 15, lawn: 10 });

const EMPTY_STATE = Object.freeze({
  lowStreak: 0, firstLowAt: null, firstLowDateEt: null, lastTick: null,
  stoppedAt: null, stopReason: null, restoreCeilingCents: null, appliedStopCents: null, stopPending: false,
});

const resetStreak = (state) => ({ ...state, lowStreak: 0, firstLowAt: null, firstLowDateEt: null });
const isMaximizeClicksStrategy = (t) => t === 'TARGET_SPEND' || t === 9;

function decideLowCapacity(base, state, { inDaytime, todayEt, tick, now }) {
  if (!inDaytime) {
    return { ...base, action: 'hold', budget_mode: null, reason: `Route rule: ${base.open_stops} open stops overnight — holding`, nextState: resetStreak(state) };
  }
  if (state.lastTick === tick) {
    return { ...base, action: 'hold', budget_mode: null, reason: `Route rule: same-tick replay (${base.open_stops} open stops) — holding`, nextState: state };
  }
  const gapMs = state.firstLowAt ? now.getTime() - Date.parse(state.firstLowAt) : NaN;
  const confirmed = state.lowStreak === 1 && state.firstLowDateEt === todayEt
    && Number.isFinite(gapMs) && gapMs >= CONFIRM_MIN_GAP_MS && gapMs <= CONFIRM_MAX_GAP_MS;
  if (confirmed) {
    return {
      ...base, action: 'stop', budget_mode: 'stop',
      reason: `Route rule: 2nd daytime tick with ${base.open_stops} open stops across next 14d (<= ${STOP_OPEN_STOPS_THRESHOLD}) — stopping`,
      nextState: { ...state, lowStreak: 2, lastTick: tick },
    };
  }
  return {
    ...base, action: 'hold', budget_mode: null,
    reason: `Route rule: 1st daytime low-capacity tick (${base.open_stops} open stops) — awaiting 2nd confirmation tick`,
    nextState: { ...state, lowStreak: 1, firstLowAt: now.toISOString(), firstLowDateEt: todayEt, lastTick: tick },
  };
}

function hasValidStopAnchor(state) {
  return Boolean(state.stoppedAt) && Number.isFinite(Date.parse(state.stoppedAt))
    && Number(state.restoreCeilingCents) > 0 && Number(state.appliedStopCents) > 0;
}

function decideStoppedRecovery(base, state, { isHigh, inDaytime, now }) {
  const cleared = isHigh ? resetStreak(state) : state;
  if (!isHigh) return { ...base, action: 'hold', budget_mode: null, reason: `Route rule: staying stopped (${base.open_stops} open stops < ${RUN_OPEN_STOPS_THRESHOLD})`, nextState: cleared };
  if (!inDaytime) return { ...base, action: 'hold', budget_mode: null, reason: `Route rule: ${base.open_stops} open stops outside 6am–7pm ET — holding recovery`, nextState: cleared };
  if (!hasValidStopAnchor(state)) {
    return { ...base, action: 'hold', budget_mode: null, reason: `Route rule: ${base.open_stops} open stops — missing stop recovery anchor, holding`, nextState: cleared };
  }
  if (now.getTime() - Date.parse(state.stoppedAt) < STOP_HOLD_MIN_MS) {
    return { ...base, action: 'hold', budget_mode: null, reason: `Route rule: ${base.open_stops} open stops — waiting 24h recovery hold`, nextState: cleared };
  }
  return { ...base, action: 'base', budget_mode: 'base', reason: `Route rule: ${base.open_stops} open stops across next 14d (>= ${RUN_OPEN_STOPS_THRESHOLD}) — restoring base`, nextState: cleared };
}

function buildDecisionBase(line, capacity, areas) {
  return {
    line,
    zips: Array.isArray(capacity?.core_corridor_zips) ? capacity.core_corridor_zips : [],
    areas: [...(areas || [])],
    open_stops: capacity?.open_stops != null ? Number(capacity.open_stops) : null,
    staffed_capacity: capacity?.staffed_capacity ?? null,
    booked_stops: capacity?.booked_stops ?? null,
    sunday_open: capacity?.sunday_open ?? 0,
    capacity_status: capacity?.status || 'unknown',
  };
}

function decideRunningLine(base, state, { isLow, isHigh, inDaytime, todayEt, tick, now }) {
  if (isLow) return decideLowCapacity(base, state, { inDaytime, todayEt, tick, now });
  const cleared = resetStreak(state);
  return isHigh
    ? { ...base, action: 'base', budget_mode: 'base', reason: `Route rule: ${base.open_stops} open stops across next 14d (>= ${RUN_OPEN_STOPS_THRESHOLD}) — running`, nextState: cleared }
    : { ...base, action: 'hold', budget_mode: null, reason: `Route rule: ${base.open_stops} open stops in hold band (5–11) — holding`, nextState: cleared };
}

function precheckRouteFillDecision(campaign, capacity, base, state) {
  if (campaign && campaign.budget_mode === 'spent') {
    return { ...base, action: 'hold', budget_mode: null, reason: 'Route rule: campaign is in spent mode — holding', nextState: state };
  }
  if (!capacity || capacity.status === 'unknown') {
    return { ...base, action: 'hold', budget_mode: null, reason: 'Route rule: 14-day capacity unknown — holding', nextState: state };
  }
  if (state.stopPending) {
    return { ...base, action: 'stop', budget_mode: 'stop', reason: 'Route rule: retrying unverified downward stop', nextState: state };
  }
  return null;
}

/** Pure autonomous 14-day capacity + 2-tick daytime 4/12 hysteresis + 24h recovery decision. */
function decideRouteFill({ campaign, line, capacity, areas = [], prevState = null, now = new Date() }) {
  const state = Object.assign({}, EMPTY_STATE, prevState);
  const base = buildDecisionBase(line || capacity?.line || 'pest', capacity, areas);
  const early = precheckRouteFillDecision(campaign, capacity, base, state);
  if (early) return early;
  const [todayEt, hourEt] = [etDateString(now), etParts(now).hour];
  const tick = capacity.tick || `${todayEt}T${String(hourEt).padStart(2, '0')}`;
  const inDaytime = hourEt >= DAYTIME_MIN_HOUR_ET && hourEt < DAYTIME_MAX_HOUR_ET;
  const isLow = capacity.status === 'unscheduled' || base.open_stops <= STOP_OPEN_STOPS_THRESHOLD;
  const isHigh = capacity.status === 'ok' && base.open_stops >= RUN_OPEN_STOPS_THRESHOLD;
  return campaign && campaign.budget_mode === 'stop'
    ? decideStoppedRecovery(base, state, { isHigh, inDaytime, now })
    : decideRunningLine(base, state, { isLow, isHigh, inDaytime, todayEt, tick, now });
}

/** Strict read-only config drift validator: Search, PRESENCE, no Partners/Display, dedicated budget, non-portfolio TARGET_SPEND <= line cap. */
function findConfigDriftError(geoRead, line) {
  const capLimit = CPC_CAPS_BY_LINE[line] ?? CPC_CAPS_BY_LINE.pest;
  if (!geoRead.search) return { nonSearch: true, error: 'the Google campaign is not a Search campaign' };
  if (!geoRead.presenceOnly) return { error: 'the campaign location option is not "Presence": set it in Google Ads' };
  if (geoRead.targetSearchNetwork !== false || geoRead.targetContentNetwork !== false) {
    return { error: 'Search Partners or Display Network is enabled: disable both in Google Ads' };
  }
  if (geoRead.explicitlySharedBudget !== false) return { error: 'the campaign uses a shared budget: switch to a dedicated budget in Google Ads' };
  if (geoRead.isPortfolioBidding === true) return { error: 'the campaign uses a portfolio bidding strategy: use standard Maximize Clicks' };
  const cap = Number(geoRead.cpcBidCeilingDollars);
  if (!isMaximizeClicksStrategy(geoRead.biddingStrategyType) || geoRead.cpcBidCeilingDollars == null || !Number.isFinite(cap) || cap <= 0 || cap > capLimit) {
    return { error: `bidding must be TARGET_SPEND (Maximize Clicks) with CPC cap > $0 and <= $${capLimit}` };
  }
  return null;
}

/** Updates per-campaign state after a verified live budget push; anchors stoppedAt and restoreCeilingCents once per episode. */
function buildStateAfterBudgetPush(mode, campaign, prevState, result, appliedAmount, now) {
  const base = { ...EMPTY_STATE, ...(prevState || {}) };
  if (mode !== 'stop') return { ...EMPTY_STATE };
  const baseDollars = Number(campaign.daily_budget_base);
  const baseCents = Math.round(baseDollars * 100);
  const floorCents = Math.round(Math.max(0.01, Math.round(baseDollars) / 100) * 100);
  const preLive = Number(result?.previousDailyBudget ?? campaign.daily_budget_current);
  const preLiveCents = Number.isFinite(preLive) && preLive > 0 ? Math.round(preLive * 100) : baseCents;
  const freshCut = result?.googleAdsUpdated === true;
  const nextCeil = freshCut && base.restoreCeilingCents
    ? Math.min(base.restoreCeilingCents, preLiveCents, baseCents)
    : (base.restoreCeilingCents || Math.min(preLiveCents, baseCents));
  return {
    ...base,
    stoppedAt: freshCut ? now.toISOString() : (base.stoppedAt || now.toISOString()),
    stopReason: base.stopReason || 'capacity',
    restoreCeilingCents: nextCeil,
    appliedStopCents: base.appliedStopCents || Math.max(Math.round(appliedAmount * 100), floorCents),
    stopPending: false,
  };
}

module.exports = {
  STATE_KEY, EXPECTED_CORE_ZIP_COUNT, STOP_OPEN_STOPS_THRESHOLD, RUN_OPEN_STOPS_THRESHOLD,
  DAYTIME_MIN_HOUR_ET, DAYTIME_MAX_HOUR_ET, CONFIRM_MIN_GAP_MS, CONFIRM_MAX_GAP_MS,
  STOP_HOLD_MIN_MS, CPC_CAPS_BY_LINE, EMPTY_STATE,
  decideRouteFill, findConfigDriftError, buildStateAfterBudgetPush,
};
