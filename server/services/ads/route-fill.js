/**
 * Autonomous Google Ads Route Fill controller (14-day forward capacity + 2-tick daytime 4/12 hysteresis + 24h recovery).
 * Reads fixed 32 Core Corridor ZIPs read-only (zero live geo writes), enforces 90-day first-touch CPA guard and
 * independent monthly portfolio spend watch, and persists separated live/shadow state in system_settings.
 * Live mutations run only when GATE_ADS_ROUTE_FILL_LIVE and GATE_ADS_BUDGET_LIVE_PUSH are both enabled.
 */
const db = require('../../models/db');
const logger = require('../logger');
const featureGates = require('../../config/feature-gates');
const { etDateString } = require('../../utils/datetime-et');
const { raiseAdminAlert } = require('../admin-alert-compose');
const routeAreas = require('./route-areas');
const portfolioSpendWatch = require('./portfolio-spend-watch');
const routeFillCpa = require('./route-fill-cpa');
const ctrl = require('./route-fill-controller');

// Lazy, like budget-manager: requiring this module must not load the google-ads-api client.
let _googleAds;
function getGoogleAds() { return _googleAds || (_googleAds = require('./google-ads')); }

let _budgetManager;
function getBudgetManager() { return _budgetManager || (_budgetManager = require('./budget-manager')); }

const LAST_KEY = 'ads.route_fill.last';
const HISTORY_KEY = 'ads.route_fill.history';
const STATE_KEY = ctrl.STATE_KEY;
const HISTORY_MAX = 200;
const ROUTE_LINES = Object.keys(routeAreas.LINES);
const MAX_CLICK_CPC_CAP_DOLLARS = ctrl.CPC_CAPS_BY_LINE.pest;
const CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS = routeFillCpa.CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS;
const CPA_GUARD_MIN_SPEND_DOLLARS = routeFillCpa.CPA_GUARD_MIN_SPEND_DOLLARS;
const CPA_GUARD_MAX_COST_PER_WON_DOLLAR = routeFillCpa.CPA_GUARD_MAX_COST_PER_WON_DOLLAR;
const MONTHLY_COMBINED_CAP_DOLLARS = portfolioSpendWatch.MONTHLY_PORTFOLIO_CAP_DOLLARS;

function isLivePushEnabled() {
  return typeof featureGates.adsRouteFillLive === 'function'
    && featureGates.adsRouteFillLive()
    && typeof featureGates.isEnabled === 'function'
    && featureGates.isEnabled('adsBudgetLivePush');
}

function parseJsonObject(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try { const o = JSON.parse(v); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
  }
  return null;
}

function parseHistory(stored) {
  let history;
  try { history = JSON.parse(stored || '[]'); } catch { history = []; }
  return Array.isArray(history) ? history : [];
}

/** The route line a campaign row is marked with ('pest' | 'lawn'), else null. */
function routeLineOf(campaign) {
  const line = parseJsonObject(campaign?.metadata)?.route_line;
  return ROUTE_LINES.includes(line) ? line : null;
}

/**
 * Pure: the change that makes a campaign show in the wanted geo ids and nowhere else.
 * current = [{ resourceName, type, geoId }]: every place, radius and location group the campaign shows in (geoId is
 * set for a place only). A wanted place stays. Everything else is removed: another ZIP, a city, a radius, a group.
 */
function diffLocations(current, wantedGeoIds) {
  const wanted = new Set(wantedGeoIds.map(String));
  const keeps = (c) => c.geoId != null && wanted.has(String(c.geoId));
  const have = new Set(current.filter(keeps).map((c) => String(c.geoId)));
  return {
    add: [...wanted].filter((id) => !have.has(id)),
    remove: current.filter((c) => !keeps(c)).map((c) => c.resourceName),
  };
}

/**
 * ZIP -> geo id, asked from Google once per run. The ids are not stored: Google can retire a location id, and a stored
 * id that is retired would be wrong for every later run.
 */
async function geoTargets(zips) {
  const found = await getGoogleAds().findPostalGeoTargets(zips);
  if (!found) throw new Error('Google did not answer the ZIP lookup');
  const known = {};
  for (const zip of zips) {
    if (/^\d+$/.test(String(found[zip] ?? ''))) known[zip] = String(found[zip]);
  }
  return known;
}

/**
 * Reads where the campaign shows and counts the change to the ZIP list. Never throws.
 *
 * A ZIP Google has no location id for is left out and named (`unmapped`); the other ZIPs still count. Every ZIP of the
 * list is a place with room, so a shorter list is still a right list. The ZIPs come from the territory table, not from
 * customer addresses.
 */
async function fallbackSearchCheck(campaign, decision, base, errorMsg) {
  const ga = getGoogleAds();
  if (decision.budget_mode === 'stop' && typeof ga.isSearchCampaign === 'function') {
    const ok = await ga.isSearchCampaign(campaign.platform_campaign_id);
    if (ok === false) return { ...base, searchVerified: false, nonSearch: true, error: 'the Google campaign is not a Search campaign' };
    if (ok === true) return { ...base, searchVerified: true, error: errorMsg };
  }
  return { ...base, error: errorMsg };
}

async function countTargets(campaign, decision, { geo, geoError }) {
  const [zips, emptyDiff] = [decision.zips || [], { add: [], remove: [] }];
  const [unmapped, wanted] = [zips.filter((z) => !geo[z]), zips.filter((z) => geo[z]).map((z) => geo[z])];
  const base = { ok: false, add: 0, remove: 0, unmapped };
  try {
    const geoRead = await getGoogleAds().readCampaignGeoTargets(campaign.platform_campaign_id);
    if (!geoRead) return { targets: await fallbackSearchCheck(campaign, decision, base, 'Google did not answer the location read'), diff: emptyDiff };
    const searchVerified = Boolean(geoRead.search);
    const drift = ctrl.findConfigDriftError(geoRead, decision.line);
    if (drift) return { targets: { ...base, searchVerified, ...drift }, diff: emptyDiff };
    if (!zips.length && decision.budget_mode === 'stop') return { targets: { ...base, searchVerified, ok: true, current: geoRead.targets.length }, diff: emptyDiff };
    if (geoError) return { targets: { ...base, searchVerified, error: geoError }, diff: emptyDiff };
    if (zips.length !== ctrl.EXPECTED_CORE_ZIP_COUNT || unmapped.length > 0 || wanted.length !== ctrl.EXPECTED_CORE_ZIP_COUNT) return { targets: { ...base, searchVerified, error: `expected ${ctrl.EXPECTED_CORE_ZIP_COUNT} mapped Core Corridor ZIPs, got ${wanted.length}` }, diff: emptyDiff };
    const diff = diffLocations(geoRead.targets, wanted);
    const exact = geoRead.targets.length === ctrl.EXPECTED_CORE_ZIP_COUNT && geoRead.targets.every((t) => t.type === 'LOCATION') && diff.add.length === 0 && diff.remove.length === 0;
    if (!exact) return { targets: { ...base, searchVerified, add: diff.add.length, remove: diff.remove.length, current: geoRead.targets.length, error: `Google geo target drift (+${diff.add.length} -${diff.remove.length}): fix 32 Core Corridor ZIPs in Google Ads` }, diff };
    return { targets: { ...base, searchVerified, ok: true, add: 0, remove: 0, current: geoRead.targets.length }, diff };
  } catch (err) { return { targets: await fallbackSearchCheck(campaign, decision, base, err.message), diff: emptyDiff }; }
}
/** Read-only verifies Search type, 32 Core Corridor ZIPs, and bidding/network settings. */
async function campaignTargets(campaign, decision, geoCtx) {
  if (!campaign.platform_campaign_id) return { targets: { ok: false, add: 0, remove: 0, unmapped: [], error: 'the campaign has no Google campaign id' }, diff: { add: [], remove: [] } };
  return countTargets(campaign, decision, geoCtx);
}

/** Lays the Google step's result over the decision. Returns the run's problem line for this campaign, or null. */
function applyTargets(decision, targets, campaign) {
  if (targets.unmapped.length) {
    decision.reason += `; no Google location for ${targets.unmapped.join(', ')}`;
    logger.warn(`[ads-route-fill] ${campaign.campaign_name}: no Google location id for ZIP ${targets.unmapped.join(', ')}`);
  }
  if (targets.ok) return null;
  // The list could not be made right, so the budget would not go to base. A stop stands: it lowers the budget and
  // needs nothing from the list.
  if (decision.budget_mode !== 'stop') decision.budget_mode = null;
  return `${campaign.campaign_name}: ${targets.error}`;
}

const targetsNote = (t) => `, list +${t.add} -${t.remove}${t.ok ? '' : ` FAILED (${t.error})`}`;

/** One campaign's entry in the history: the decision in numbers, no ZIP list. */
const compactCampaign = (c) => {
  const out = {
    campaign_id: c.campaign_id,
    line: c.line,
    status: c.status,
    budget_mode: c.budget_mode,
    zips: c.zips.length,
    areas: c.areas,
    targets: { ok: c.targets.ok, add: c.targets.add, remove: c.targets.remove, unmapped: c.targets.unmapped.length },
  };
  if (c.phase) out.phase = c.phase;
  if (c.weekly_stops != null) out.weekly_stops = c.weekly_stops;
  if (c.staffed_capacity != null) out.staffed_capacity = c.staffed_capacity;
  if (c.open_stops != null) out.open_stops = c.open_stops;
  if (c.cpa_guard) out.cpa_guard = c.cpa_guard;
  if (c.monthly_cap_guard) out.monthly_cap_guard = c.monthly_cap_guard;
  if (c.push) out.push = c.push;
  if (c.push_skipped) out.push_skipped = c.push_skipped;
  return out;
};

function cpaAlertOutcome(pushResult, liveGateOn) {
  if (liveGateOn && pushResult?.ok === false) return 'pause_failed';
  return liveGateOn && pushResult?.paused ? 'paused' : 'manual';
}
function cpaAlertWhy(outcome) {
  if (outcome === 'pause_failed') return 'A Route Fill search campaign hit its spend guard and auto-pause failed, pause it manually.';
  if (outcome === 'paused') return 'A Route Fill search campaign hit its spend guard and was paused on Google.';
  return 'A Route Fill search campaign hit its spend guard while live control is off, review in Ads.';
}
async function notifyCpaGuardTripped(campaign, pushResult, liveGateOn, now) {
  const [monthKey, pauseOutcome] = [etDateString(now).slice(0, 7), cpaAlertOutcome(pushResult, liveGateOn)];
  try {
    await raiseAdminAlert('lead', { area: 'Leads', severity: 'needs-you', action: 'Route Fill ad hit CPA guard', why: cpaAlertWhy(pauseOutcome), subject: { type: 'check', id: campaign.id }, doneWhen: 'pause_campaign', who: 'person', link: '/admin/ppc?tab=route-fill' }, { bell: true, dedupeKey: `ads-route-fill:cpa-guard:${campaign.id}:${monthKey}`, metadata: { pauseOutcome }, refreshOnDedupe: true, bumpOnRefresh: true, ringOnRefresh: (_row, meta) => (meta?.pauseOutcome || null) !== pauseOutcome });
  } catch (err) { logger.warn(`[ads-route-fill] CPA guard alert failed for ${campaign.campaign_name}: ${err.message}`); }
}
/** Loads separated live/shadow controller state from system_settings. Returns null on read failure (fail closed). */
async function loadControllerState(conn) {
  try {
    const raw = parseJsonObject((await conn('system_settings').where({ key: STATE_KEY }).first())?.value);
    return { live: parseJsonObject(raw?.live) || {}, shadow: parseJsonObject(raw?.shadow) || {} };
  } catch (err) {
    logger.error(`[ads-route-fill] failed to read ${STATE_KEY}: ${err.message}`);
    return null;
  }
}

/** Validates base budget, restore ceiling, 1% stop floor, shared spend cap, and current-budget equality. */
function computeBudgetPlan(campaign, mode, prevState) {
  const baseBudget = parseFloat(campaign.daily_budget_base);
  if (campaign.daily_budget_base == null || !Number.isFinite(baseBudget) || baseBudget <= 0) return { ok: false, skipped: 'missing_base_budget' };
  const stopBudget = Math.max(0.01, Math.round(baseBudget) / 100);
  const ceiling = prevState?.restoreCeilingCents > 0 ? prevState.restoreCeilingCents / 100 : baseBudget;
  const targetBudget = mode === 'stop' ? stopBudget : Math.round(Math.min(baseBudget, ceiling) * 100) / 100;
  const maxDailyBudget = Number(getBudgetManager().MAX_DAILY_BUDGET) || 1000;
  if (targetBudget > baseBudget || targetBudget > maxDailyBudget) return { ok: false, skipped: 'budget_cap_exceeded' };
  const expectedCents = Math.round(targetBudget * 100);
  const currentParsed = parseFloat(campaign.daily_budget_current);
  const currentCents = Number.isFinite(currentParsed) ? Math.round(currentParsed * 100) : null;
  const budgetMatches = mode === 'stop'
    ? campaign.budget_mode === 'stop' && currentCents !== null && currentCents <= expectedCents
    : campaign.budget_mode === 'base';
  return { ok: true, baseBudget, targetBudget, budgetMatches };
}

function hasActiveOwnerHold(metadata, todayEt) {
  const bm = getBudgetManager();
  return typeof bm.activeBudgetHold === 'function' && Boolean(bm.activeBudgetHold(metadata, todayEt));
}

function isEmergencyStop(decision) {
  return decision.budget_mode === 'stop'
    && Boolean(decision.cpa_guard?.tripped || decision.monthly_cap_guard?.tripped);
}

function preflightSkipReason(item, { todayEt, budgetPlan }) {
  const { campaign, decision, targets } = item;
  const hasProblems = Boolean(item.problems?.length);
  const blocked = [
    [campaign.status !== 'active', 'campaign_not_active'],
    [!decision.budget_mode && decision.action === 'hold', 'hold'],
    [!decision.budget_mode || !campaign.platform_campaign_id || targets.nonSearch || !targets.searchVerified, 'preflight_failed'],
    [decision.budget_mode !== 'stop' && (hasProblems || !targets.ok), 'preflight_failed'],
    [hasActiveOwnerHold(campaign.metadata, todayEt), 'budget_hold'],
    [!budgetPlan.ok, budgetPlan.skipped],
    [!decision.nextState?.stopPending && budgetPlan.budgetMatches, 'no_change'],
  ].find(([hit]) => hit);
  return blocked ? blocked[1] : null;
}

async function verifyEmergencySearchType(campaign, targets) {
  if (targets?.nonSearch) return false;
  if (targets?.searchVerified) return true;
  const ga = getGoogleAds();
  if (typeof ga.isSearchCampaign === 'function') {
    const confirmed = await ga.isSearchCampaign(campaign.platform_campaign_id);
    if (confirmed === false) return false;
    if (confirmed === true) return true;
  }
  throw new Error(targets?.error || 'Google did not confirm Search campaign type');
}

async function pushEmergencyPause(campaign, decision, targets, todayEt) {
  if (!campaign.platform_campaign_id) return { attempted: false, skipped: 'preflight_failed' };
  if (!(await verifyEmergencySearchType(campaign, targets))) return { attempted: false, skipped: 'preflight_failed' };
  const result = await getBudgetManager().pauseCampaignEmergency(campaign.id, decision.reason, { trigger: 'auto' });
  return {
    attempted: true, ok: true, date_et: todayEt, action: 'pause', paused: true,
    googleAdsUpdated: Boolean(result?.googleAdsUpdated),
    budget: { changed: !result?.noop, mode: 'paused', amount: 0 },
  };
}

function buildSetModePushOpts(mode, line, prevState, todayEt, now) {
  const s = prevState || {};
  const common = { requireLivePush: true, requireActive: true, trigger: 'auto', allowSameModeReconcile: true, respectActiveHold: true, holdCheckDate: todayEt, verifyReadback: true, requireRouteLine: line };
  if (mode === 'stop') {
    return { ...common, preventRaise: true, routeFillStopAnchor: { nowIso: now.toISOString(), stoppedAt: s.stoppedAt || now.toISOString(), restoreCeilingCents: s.restoreCeilingCents || null, appliedStopCents: s.appliedStopCents || null }, ...(s.stopPending ? { forceLiveVerify: true } : {}) };
  }
  return {
    ...common, routeFillStopAnchor: true,
    ...(s.stoppedAt ? { expectedStopAt: s.stoppedAt } : {}),
    ...(s.restoreCeilingCents > 0 ? { restoreCeilingDollars: s.restoreCeilingCents / 100 } : {}),
    ...(s.appliedStopCents > 0 ? { expectedLiveBudgetDollars: s.appliedStopCents / 100 } : {}),
  };
}
function stateAfterSkip(skipped, decision, prevState) {
  const preserved = { ...ctrl.EMPTY_STATE, ...(prevState || {}) };
  if (skipped === 'hold') return decision.nextState;
  if (skipped === 'no_change') return decision.budget_mode === 'base' ? { ...ctrl.EMPTY_STATE } : decision.nextState;
  if (skipped !== 'campaign_not_active' && decision.action !== 'stop' && decision.nextState) {
    const { lowStreak, firstLowAt, firstLowDateEt, lastTick } = decision.nextState;
    return { ...preserved, lowStreak, firstLowAt, firstLowDateEt, lastTick };
  }
  return preserved;
}
function buildPendingStopState(err, campaign, preserved, now) {
  const baseDollars = Number(campaign.daily_budget_base);
  const [baseCents, floorCents] = [Math.round(baseDollars * 100), Math.round(Math.max(0.01, Math.round(baseDollars) / 100) * 100)];
  const preLive = Number(err.previousDailyBudget ?? campaign.daily_budget_current);
  const preCents = preLive > 0 ? Math.round(preLive * 100) : baseCents;
  const stopCents = Math.max(Math.round((Number(err.attemptedBudget) || 0) * 100), floorCents);
  const freshCut = err.previousDailyBudget != null && preLive > stopCents / 100;
  const nextCeil = freshCut ? Math.min(preserved.restoreCeilingCents || baseCents, preCents, baseCents) : (preserved.restoreCeilingCents || Math.min(preCents, baseCents));
  return { ...preserved, stopPending: true, stoppedAt: freshCut ? now.toISOString() : (preserved.stoppedAt || now.toISOString()), stopReason: preserved.stopReason || 'capacity', restoreCeilingCents: nextCeil, appliedStopCents: preserved.appliedStopCents || stopCents };
}
function handlePushCampaignError(err, campaign, prevState, now) {
  const preserved = { ...ctrl.EMPTY_STATE, ...(prevState || {}) };
  if (err?.code === 'live_budget_mismatch') {
    logger.warn(`[ads-route-fill] ${campaign.campaign_name}: manual Google budget edit detected ($${err.observedBudget}) — skipping recovery`);
    return { pushResult: { attempted: false, skipped: 'manual_budget_edit', observedBudget: err.observedBudget }, nextState: preserved };
  }
  if (err?.code === 'route_line_changed' || err?.code === 'campaign_spent_mode' || err?.code === 'stop_anchor_changed') {
    logger.warn(`[ads-route-fill] ${campaign.campaign_name}: skipped under budget lock (${err.code})`);
    return { pushResult: { attempted: false, skipped: err.code }, nextState: preserved };
  }
  const nextState = err?.stopPending ? buildPendingStopState(err, campaign, preserved, now) : preserved;
  logger.error(`[ads-route-fill] ${campaign.campaign_name}: live push error: ${err.message}`);
  return { pushResult: { attempted: true, ok: false, error: err.message }, nextState };
}
async function runVerifiedModePush(campaign, decision, budgetPlan, { todayEt, prevState, now }) {
  const mode = decision.budget_mode;
  const result = await getBudgetManager().setMode(campaign.id, mode, decision.reason, buildSetModePushOpts(mode, decision.line, prevState, todayEt, now));
  if (result?.skipped === 'budget_hold') return { pushResult: { attempted: false, skipped: 'budget_hold' }, nextState: { ...ctrl.EMPTY_STATE, ...(prevState || {}) } };
  if (mode === 'stop' && prevState?.stopPending && result?.livePushAttempted === false) throw Object.assign(new Error('pending stop did not verify live Google Ads budget'), { code: 'live_stop_unverified', stopPending: true });
  const amount = Number.isFinite(Number(result?.newBudget)) ? Number(result.newBudget) : budgetPlan.targetBudget;
  return { pushResult: { attempted: true, ok: true, date_et: todayEt, budget: { changed: !result?.noop, mode, amount } }, nextState: ctrl.buildStateAfterBudgetPush(mode, campaign, decision.nextState, result, amount, now) };
}
/** Executes the live push for one campaign (verified pause for emergency stops, budget-only for capacity). Never throws. */
async function pushCampaignLive(item, { todayEt, prevState, now }) {
  const { campaign, decision, targets } = item;
  try {
    if (isEmergencyStop(decision)) {
      const pushResult = await pushEmergencyPause(campaign, decision, targets, todayEt);
      const preserved = { ...ctrl.EMPTY_STATE, ...(prevState || {}) };
      return { pushResult, nextState: pushResult.ok ? { ...preserved, stopReason: 'emergency', stopPending: false } : preserved };
    }
    const budgetPlan = computeBudgetPlan(campaign, decision.budget_mode, prevState);
    const skipped = preflightSkipReason(item, { todayEt, budgetPlan });
    if (skipped) return { pushResult: { attempted: false, skipped }, nextState: stateAfterSkip(skipped, decision, prevState) };
    return await runVerifiedModePush(campaign, decision, budgetPlan, { todayEt, prevState, now });
  } catch (err) {
    return handlePushCampaignError(err, campaign, prevState, now);
  }
}

/** Saves latest run, rolling history, and separated live/shadow controller state in one transaction. */
async function saveRun(conn, run, controllerState, now) {
  await conn.transaction(async (trx) => {
    const prior = await trx('system_settings').where({ key: HISTORY_KEY }).first();
    const kept = parseHistory(prior?.value).filter((entry) => !entry || entry.tick !== run.tick);
    const entry = { at: run.at, tick: run.tick, mode: run.mode, campaigns: run.campaigns.map(compactCampaign) };
    const history = [...kept, entry].slice(-HISTORY_MAX);
    const upsert = (key, value, description) => trx('system_settings')
      .insert({ key, value, category: 'ads', description })
      .onConflict('key')
      .merge({ value, updated_at: now });
    await upsert(LAST_KEY, JSON.stringify(run), 'Latest ads route-fill run');
    await upsert(HISTORY_KEY, JSON.stringify(history), `Recent ads route-fill runs (last ${HISTORY_MAX})`);
    if (controllerState) await upsert(STATE_KEY, JSON.stringify(controllerState), 'Autonomous route-fill controller state (live/shadow separated)');
  });
}

/**
 * One run of the record (and once-daily live push when GATE_ADS_ROUTE_FILL_LIVE + GATE_ADS_BUDGET_LIVE_PUSH are on).
 *
 * Returns { tick, campaigns, problems }:
 *   campaigns: one entry per marked campaign: { campaign_id, platform_campaign_id, campaign_name, status, line,
 *              budget_mode: 'base' | 'stop' | null, reason, zips, areas, targets, [push], [push_skipped] }.
 *   problems:  one line per campaign that failed a check or could not be read, plus a failed save. Empty = clean.
 * With no marked campaign it reads nothing more and returns tick null.
 * Throws when the route record cannot be built; nothing is recorded then.
 */
function applyStopDecision(decision, guardKey, guardResult, reason) {
  decision.action = 'stop';
  decision.budget_mode = 'stop';
  decision.zips = [];
  decision.areas = [];
  decision[guardKey] = guardResult;
  decision.reason = reason;
}

function markGuardFailure(item, problems, message) {
  if (item.decision.budget_mode !== 'stop') {
    item.decision.budget_mode = null;
    item.decision.zips = [];
  }
  item.problems.push(message);
  problems.push(message);
}

function applyMonthlyCapStop(picked, monthlyCap) {
  for (const { decision } of picked) {
    if (decision.cpa_guard?.tripped) {
      decision.monthly_cap_guard = monthlyCap;
      continue;
    }
    applyStopDecision(
      decision,
      'monthly_cap_guard',
      monthlyCap,
      `Monthly cap guard: $${monthlyCap.monthSpend} portfolio ad spend reached $${monthlyCap.capDollars}/mo ceiling`,
    );
  }
}

async function applyCpaGuards(conn, picked, portfolio, problems, now) {
  for (const item of picked) {
    const { campaign, decision } = item;
    try {
      const cpaGuard = await routeFillCpa.evaluateCpaGuard(conn, campaign, { now });
      if (cpaGuard.earlyZeroWinWarning) decision.cpa_guard = cpaGuard;
      if (!cpaGuard.tripped) continue;
      const reason = cpaGuard.trigger === 'zero_qualified_leads'
        ? `CPA guard: $${cpaGuard.spend} spent with 0 qualified leads`
        : `CPA guard: $${cpaGuard.spend} spent with ${cpaGuard.wonCustomers} won customer(s) (> $${CPA_GUARD_MAX_COST_PER_WON_DOLLAR}/won)`;
      applyStopDecision(decision, 'cpa_guard', cpaGuard, reason);
      if (cpaGuard.latchError) problems.push(`${campaign.campaign_name}: CPA latch failed to persist (${cpaGuard.latchError})`);
    } catch (err) {
      markGuardFailure(item, problems, `${campaign.campaign_name}: CPA guard check failed (${err.message})`);
    }
  }
  if (portfolio?.error) {
    for (const item of picked) {
      markGuardFailure(item, problems, `${item.campaign.campaign_name}: Monthly cap guard check failed (${portfolio.error})`);
    }
    return;
  }
  if (portfolio?.tripped) {
    applyMonthlyCapStop(picked, portfolio);
    return;
  }
  if (!portfolio?.syncIncomplete) return;
  for (const item of picked) {
    markGuardFailure(item, problems, `${item.campaign.campaign_name}: Monthly spend sync incomplete (${portfolio.staleJobs.join(', ')})`);
  }
}

async function lookupRunGeoTargets(picked) {
  const allZips = [...new Set(picked.flatMap((p) => p.decision.zips))].sort();
  if (!allZips.length) return { geo: {}, geoError: null };
  try {
    return { geo: await geoTargets(allZips), geoError: null };
  } catch (err) {
    return { geo: {}, geoError: err.message };
  }
}

async function runIndependentPortfolioWatch(conn, now, problems) {
  try {
    return await portfolioSpendWatch.evaluatePortfolioSpend(conn, { now });
  } catch (err) {
    problems.push(`Portfolio spend watch failed (${err.message})`);
    return { error: err.message, tripped: false, syncIncomplete: true, staleJobs: [], alertableStaleJobs: [] };
  }
}

async function emergencyPauseActiveCampaigns(campaigns, reason, todayEt, problems) {
  const summary = { paused: 0, failed: 0 };
  for (const campaign of campaigns) {
    if (!campaign.platform_campaign_id) continue;
    try {
      const ga = getGoogleAds();
      const searchOk = typeof ga.isSearchCampaign === 'function'
        ? await ga.isSearchCampaign(campaign.platform_campaign_id)
        : (await ga.readCampaignGeoTargets(campaign.platform_campaign_id))?.search ?? null;
      if (searchOk === null) throw new Error('Google did not confirm Search campaign type');
      if (!searchOk) continue;
      await getBudgetManager().pauseCampaignEmergency(campaign.id, reason, { trigger: 'auto' });
      summary.paused += 1;
    } catch (err) {
      summary.failed += 1;
      problems.push(`${campaign.campaign_name}: emergency pause failed (${err.message})`);
    }
  }
  return summary;
}

async function runLivePushBatch(evaluated, bucketState, problems, now) {
  const pauseSummary = { paused: 0, failed: 0 };
  const todayEt = etDateString(now);
  for (const item of evaluated) {
    const cid = String(item.campaign.id);
    const { pushResult, nextState } = await pushCampaignLive(item, { todayEt, prevState: bucketState[cid], now });
    item.entry.push = pushResult;
    if (pushResult.skipped) item.entry.push_skipped = pushResult.skipped;
    bucketState[cid] = nextState;
    const failed = pushResult.attempted && pushResult.ok === false;
    if (failed) {
      if (isEmergencyStop(item.decision)) pauseSummary.failed += 1;
      problems.push(`${item.campaign.campaign_name}: live push failed (${pushResult.error || 'unknown error'})`);
    } else if (pushResult.paused) {
      pauseSummary.paused += 1;
    }
  }
  return pauseSummary;
}

function nextShadowState(item, prevState, todayEt, now) {
  const { campaign, decision, targets } = item;
  const prevMode = prevState?.simulatedMode || campaign.budget_mode;
  const preserved = { ...ctrl.EMPTY_STATE, ...(prevState || {}), simulatedMode: prevMode };
  if (isEmergencyStop(decision)) {
    const canPause = Boolean(campaign.platform_campaign_id && !targets?.nonSearch && targets?.searchVerified);
    return canPause ? { ...preserved, stopReason: 'emergency', stopPending: false } : preserved;
  }
  const simCamp = { ...campaign, budget_mode: prevMode };
  const skipped = preflightSkipReason({ ...item, campaign: simCamp }, { todayEt, budgetPlan: computeBudgetPlan(simCamp, decision.budget_mode, prevState) });
  if (skipped) return { ...stateAfterSkip(skipped, decision, prevState), simulatedMode: prevMode };
  if (decision.budget_mode === 'stop') {
    const floor = Math.max(0.01, Math.round(Number(campaign.daily_budget_base) || 0) / 100);
    return { ...ctrl.buildStateAfterBudgetPush('stop', campaign, decision.nextState, { googleAdsUpdated: true, previousDailyBudget: campaign.daily_budget_current }, floor, now), simulatedMode: 'stop' };
  }
  return { ...ctrl.EMPTY_STATE, simulatedMode: 'base' };
}

async function applyLivePushes(evaluated, bucketState, portfolio, problems, now, liveGateOn) {
  const pauseSummary = liveGateOn
    ? await runLivePushBatch(evaluated, bucketState, problems, now)
    : { paused: 0, failed: 0 };
  if (!liveGateOn) {
    const todayEt = etDateString(now);
    for (const item of evaluated) bucketState[String(item.campaign.id)] = nextShadowState(item, bucketState[String(item.campaign.id)], todayEt, now);
  }
  for (const item of evaluated) {
    if (item.decision.cpa_guard?.tripped) {
      await notifyCpaGuardTripped(item.campaign, item.entry.push, liveGateOn, now);
    } else if (item.decision.cpa_guard?.earlyZeroWinWarning) {
      await routeFillCpa.notifyEarlyZeroWinWarning(item.campaign, item.decision.cpa_guard, now);
    }
  }
  await portfolioSpendWatch.notifyPortfolioSpend(portfolio, { liveGateOn, pauseSummary, now });
}

async function saveLastOnly(conn, run, now, problems) {
  try {
    await conn('system_settings')
      .insert({ key: LAST_KEY, value: JSON.stringify(run), category: 'ads', description: 'Latest ads route-fill run' })
      .onConflict('key')
      .merge({ value: JSON.stringify(run), updated_at: now });
  } catch (err) {
    problems.push(`the run was not saved: ${err.message}`);
  }
}

function mergeAtomicStopAnchor(prevState, campaign, mode) {
  if (mode !== 'live') return prevState;
  if (campaign.budget_mode === 'base') {
    if (!prevState || prevState.stopPending) return prevState;
    return { ...ctrl.EMPTY_STATE, ...prevState, stoppedAt: null, stopReason: null, restoreCeilingCents: null, appliedStopCents: null };
  }
  if (campaign.budget_mode !== 'stop') return prevState;
  const anchor = parseJsonObject(parseJsonObject(campaign.metadata)?.route_fill_stop);
  const base = { ...ctrl.EMPTY_STATE, ...(prevState || {}) };
  if (!anchor) return base.stopPending ? base : { ...base, stoppedAt: null, stopReason: null, restoreCeilingCents: null, appliedStopCents: null };
  return { ...base, stoppedAt: anchor.stoppedAt || null, restoreCeilingCents: anchor.restoreCeilingCents || null, appliedStopCents: anchor.appliedStopCents || null };
}
function buildPickedCampaigns(campaigns, capBundle, controllerState, mode, now) {
  const bucketState = controllerState ? controllerState[mode] : {};
  const picked = campaigns.map((c) => {
    const [cid, line] = [String(c.id), routeLineOf(c)];
    const prev = mergeAtomicStopAnchor(bucketState[cid], c, mode);
    if (mode === 'live' && prev) bucketState[cid] = prev;
    const view = mode === 'shadow' && prev?.simulatedMode ? { ...c, budget_mode: prev.simulatedMode } : c;
    const decision = ctrl.decideRouteFill({ campaign: view, line, capacity: capBundle.lines[line], areas: routeAreas.CORE_CORRIDOR_AREAS, prevState: prev, now });
    if (!controllerState && decision.budget_mode !== 'stop') decision.budget_mode = null;
    return { campaign: c, decision, problems: controllerState ? [] : [`controller state unreadable (${STATE_KEY})`] };
  });
  return { bucketState, picked };
}

async function recordRun({ now = new Date(), conn = db } = {}) {
  const problems = [];
  const liveGateOn = isLivePushEnabled();
  const mode = liveGateOn ? 'live' : 'shadow';
  const portfolio = await runIndependentPortfolioWatch(conn, now, problems);
  const rows = await conn('ad_campaigns').where('platform', 'google_ads');
  const campaigns = rows.filter((c) => ['active', 'paused'].includes(c.status) && routeLineOf(c));
  if (!campaigns.length) {
    await portfolioSpendWatch.notifyPortfolioSpend(portfolio, { liveGateOn, pauseSummary: { paused: 0, failed: 0 }, now });
    await saveLastOnly(conn, { at: now.toISOString(), tick: null, mode, portfolio, campaigns: [] }, now, problems);
    return { tick: null, campaigns: [], portfolio, problems };
  }

  let capBundle;
  try {
    capBundle = await routeAreas.loadLineCapacity14d(conn, now, [...new Set(campaigns.map(routeLineOf))]);
  } catch (err) {
    const pauseSummary = portfolio.tripped && liveGateOn
      ? await emergencyPauseActiveCampaigns(campaigns, `Monthly cap guard: $${portfolio.monthSpend} portfolio spend`, etDateString(now), problems)
      : { paused: 0, failed: 0 };
    await portfolioSpendWatch.notifyPortfolioSpend(portfolio, { liveGateOn, pauseSummary, now });
    await saveLastOnly(conn, { at: now.toISOString(), tick: null, mode, portfolio, error: err.message, campaigns: [] }, now, problems);
    throw err;
  }

  const controllerState = await loadControllerState(conn);
  if (!controllerState) problems.push(`failed to read controller state (${STATE_KEY})`);
  const { bucketState, picked } = buildPickedCampaigns(campaigns, capBundle, controllerState, mode, now);
  await applyCpaGuards(conn, picked, portfolio, problems, now);
  const { geo, geoError } = await lookupRunGeoTargets(picked);

  const run = { at: now.toISOString(), tick: capBundle.tick, mode, dates: capBundle.dates, portfolio, campaigns: [] };
  const evaluated = [];
  for (const item of picked) {
    const { campaign, decision } = item;
    const { targets, diff } = await campaignTargets(campaign, decision, { geo, geoError });
    const problem = applyTargets(decision, targets, campaign);
    if (problem) {
      item.problems.push(problem);
      problems.push(problem);
    }
    const { nextState: _ns, ...publicDecision } = decision;
    const entry = {
      campaign_id: campaign.id,
      platform_campaign_id: campaign.platform_campaign_id || null,
      campaign_name: campaign.campaign_name,
      status: campaign.status,
      ...publicDecision,
      targets,
    };
    run.campaigns.push(entry);
    evaluated.push({ campaign, decision, targets, diff, entry, problems: item.problems });
    logger.info(`[ads-route-fill] ${campaign.campaign_name} (${decision.line}, ${campaign.status}): ${decision.action}/${decision.budget_mode || 'hold'}${targetsNote(targets)}`);
  }

  await applyLivePushes(evaluated, bucketState, portfolio, problems, now, liveGateOn);

  try {
    await saveRun(conn, run, controllerState, now);
  } catch (err) {
    problems.push(`the run was not saved: ${err.message}`);
  }
  return { tick: capBundle.tick, campaigns: run.campaigns, portfolio, problems };
}

/**
 * The cron's step. Logs each problem with its tick, and throws when the run had one, so job_health shows a failed
 * 'ads-route-fill' tick with its cause. A run with no marked campaign is a clean tick.
 */
async function recordRouteFill(opts) {
  const run = await recordRun(opts);
  for (const problem of run.problems) logger.error(`[ads-route-fill] tick ${run.tick}: ${problem}`);
  if (run.problems.length) {
    throw new Error(`route fill record: ${run.problems.length} problem(s) in tick ${run.tick}, first: ${run.problems[0]}`);
  }
  return run;
}

module.exports = {
  LAST_KEY,
  HISTORY_KEY,
  STATE_KEY,
  HISTORY_MAX,
  ROUTE_LINES,
  EXPECTED_CORE_ZIP_COUNT: ctrl.EXPECTED_CORE_ZIP_COUNT,
  STOP_OPEN_STOPS_THRESHOLD: ctrl.STOP_OPEN_STOPS_THRESHOLD,
  RUN_OPEN_STOPS_THRESHOLD: ctrl.RUN_OPEN_STOPS_THRESHOLD,
  CPC_CAPS_BY_LINE: ctrl.CPC_CAPS_BY_LINE,
  MAX_CLICK_CPC_CAP_DOLLARS,
  CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS,
  CPA_GUARD_MIN_SPEND_DOLLARS,
  CPA_GUARD_MAX_COST_PER_WON_DOLLAR,
  MONTHLY_COMBINED_CAP_DOLLARS,
  routeLineOf,
  decideRouteFill: ctrl.decideRouteFill,
  diffLocations,
  evaluateMonthlyCapGuard: portfolioSpendWatch.evaluatePortfolioSpend,
  evaluateCpaGuard: routeFillCpa.evaluateCpaGuard,
  recordRun,
  recordRouteFill,
};
