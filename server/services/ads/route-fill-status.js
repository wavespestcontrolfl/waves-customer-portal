/**
 * Pure read-only status snapshot for the Admin PPC Route Fill screen (`GET /api/admin/ads/route-fill`).
 * Never writes to the database, never loads google-ads.js, and never invokes recordRun / evaluateCpaGuard /
 * evaluatePortfolioSpend. Returns display-ready status enums, exact safety limits, and separated watch-only
 * vs real Google budget change histories.
 */
const db = require('../../models/db');
const featureGates = require('../../config/feature-gates');
const { etDateString } = require('../../utils/datetime-et');
const { validDateOnly } = require('../../utils/date-only');
const ctrl = require('./route-fill-controller');
const {
  CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS, CPA_GUARD_ZERO_WIN_WARN_DOLLARS,
  CPA_GUARD_MIN_SPEND_DOLLARS, CPA_GUARD_MAX_COST_PER_WON_DOLLAR, CPA_LATCH_KEY,
} = require('./route-fill-cpa');
const { MONTHLY_PORTFOLIO_CAP_DOLLARS, MONTHLY_PORTFOLIO_WARN_RATIO, CAP_LATCH_KEY } = require('./portfolio-spend-watch');

const LAST_KEY = 'ads.route_fill.last';
const HISTORY_KEY = 'ads.route_fill.history';
const STATE_KEY = ctrl.STATE_KEY;
const SETTING_KEYS = [LAST_KEY, STATE_KEY, HISTORY_KEY, CPA_LATCH_KEY, CAP_LATCH_KEY];
const ROUTE_LINES = ['pest', 'lawn'];
const JOB_NAME = 'ads-route-fill';
// Cron runs every 2 hours; >150 min flags a missed tick without false-alarming between normal runs.
const STALE_AFTER_MS = 150 * 60 * 1000;
const SHADOW_WINDOW_DAYS = 14;
const HISTORY_RETENTION_LIMIT = 120;
const RECENT_BUDGET_LOG_LIMIT = 15;
const PORTFOLIO_SCOPE_NOTE_LIVE = 'Tracks Google Ads, LSA, and Meta together. At cap it auto-pauses eligible Route Fill campaigns only; other Search ads, LSA, and Meta continue separately.';
const PORTFOLIO_SCOPE_NOTE_WATCH = 'Tracks Google Ads, LSA, and Meta together. Watch-only mode does not auto-pause campaigns; review and pause manually if reached. Other Search ads, LSA, and Meta continue separately.';
const PORTFOLIO_SCOPE_NOTE = PORTFOLIO_SCOPE_NOTE_LIVE;

function scopeNoteForMode(effectiveMode) {
  return effectiveMode === 'live' ? PORTFOLIO_SCOPE_NOTE_LIVE : PORTFOLIO_SCOPE_NOTE_WATCH;
}

function parseJsonObject(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v !== 'string') return null;
  try { const o = JSON.parse(v); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
}
function parseJsonArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v !== 'string') return [];
  try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; }
}
function toNum(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function isoOrNull(ts) {
  if (!ts) return null;
  const ms = ts instanceof Date ? ts.getTime() : Date.parse(ts);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
function routeLineOf(campaign) {
  const line = parseJsonObject(campaign?.metadata)?.route_line;
  return ROUTE_LINES.includes(line) ? line : null;
}

function activeOwnerHold(metadata, todayEt) {
  const hold = parseJsonObject(parseJsonObject(metadata)?.budget_hold);
  const validMode = hold && (hold.mode === 'base' || hold.mode === 'stop');
  const validUntil = typeof hold?.until === 'string' && validDateOnly(hold.until) && hold.until >= todayEt;
  return validMode && validUntil
    ? { active: true, mode: hold.mode, until: hold.until }
    : { active: false, mode: null, until: null };
}

function resolveGates(lastRun) {
  const routeFillLive = Boolean(featureGates.adsRouteFillLive());
  const budgetLivePush = Boolean(featureGates.isEnabled('adsBudgetLivePush'));
  const effectiveMode = routeFillLive && budgetLivePush ? 'live' : 'shadow';
  const lastRunMode = lastRun?.mode === 'live' || lastRun?.mode === 'shadow' ? lastRun.mode : null;
  return { routeFillLive, budgetLivePush, effectiveMode, lastRunMode, mismatch: Boolean(lastRunMode && lastRunMode !== effectiveMode) };
}

function buildHealth(jobRow, lastRun, nowMs) {
  const lastAtMs = lastRun?.at ? Date.parse(lastRun.at) : NaN;
  const hasValidAt = Number.isFinite(lastAtMs);
  return {
    lastStatus: jobRow?.last_status || null,
    lastRunAt: isoOrNull(jobRow?.last_started_at),
    lastFinishedAt: isoOrNull(jobRow?.last_finished_at),
    lastSuccessAt: isoOrNull(jobRow?.last_success_at),
    lastError: jobRow?.last_error || null,
    consecutiveFailures: Number(jobRow?.consecutive_failures || 0),
    isStale: Boolean(lastRun && (!hasValidAt || nowMs - lastAtMs > STALE_AFTER_MS)),
    ageMinutes: hasValidAt ? Math.max(0, Math.round((nowMs - lastAtMs) / 60000)) : null,
    staleThresholdMinutes: Math.round(STALE_AFTER_MS / 60000),
  };
}

function resolveTopStatus(lastRun, health, gates) {
  if (!lastRun) return 'never_ran';
  if (health.isStale) return 'stale';
  if (gates.mismatch) return 'mode_mismatch';
  if (health.lastStatus === 'failed' || lastRun.error) return 'failed';
  return gates.effectiveMode === 'live' ? 'live' : 'watch_only';
}

function buildUnavailablePortfolio({ currentMonthKey, capDollars, warnDollars, capLatch, latchMatches, error, scopeNote }) {
  return {
    status: latchMatches ? 'tripped' : 'unavailable', monthKey: currentMonthKey,
    monthSpend: latchMatches ? toNum(capLatch.monthSpend) : null, capDollars, warnDollars, pctOfCap: null,
    byPlatform: { google_ads: null, google_lsa: null, facebook: null },
    tripped: latchMatches, latched: latchMatches, latchTrippedAt: latchMatches ? (capLatch.trippedAt || null) : null,
    warning80: latchMatches, syncIncomplete: true, isFloor: false,
    staleJobs: [], alertableStaleJobs: [], awaitingTodaySync: [], error: error || null, scopeNote,
  };
}

function resolvePortfolioStatus({ tripped, alertableStaleJobs, warning80, awaitingTodaySync, syncIncomplete }) {
  if (tripped) return 'tripped';
  if (alertableStaleJobs.length > 0) return 'sync_stale';
  if (warning80) return 'warning_80';
  if (awaitingTodaySync.length > 0 || syncIncomplete) return 'awaiting_sync';
  return 'ok';
}

function normalizePlatformSpend(rawByPlatform) {
  const p = parseJsonObject(rawByPlatform) || {};
  return { google_ads: toNum(p.google_ads) ?? 0, google_lsa: toNum(p.google_lsa) ?? 0, facebook: toNum(p.facebook) ?? 0 };
}

function buildLivePortfolio(raw, { currentMonthKey, capDollars, warnDollars, capLatch, latchMatches, scopeNote }) {
  const monthSpend = toNum(raw.monthSpend) ?? 0;
  const staleJobs = Array.isArray(raw.staleJobs) ? raw.staleJobs : [];
  const alertableStaleJobs = Array.isArray(raw.alertableStaleJobs) ? raw.alertableStaleJobs : [];
  const awaitingTodaySync = Array.isArray(raw.awaitingTodaySync) ? raw.awaitingTodaySync : [];
  const syncIncomplete = Boolean(raw.syncIncomplete || staleJobs.length > 0);
  const tripped = Boolean(raw.tripped || latchMatches);
  const warning80 = Boolean(raw.warning80 || tripped || monthSpend >= warnDollars);
  return {
    status: resolvePortfolioStatus({ tripped, alertableStaleJobs, warning80, awaitingTodaySync, syncIncomplete }),
    monthKey: raw.monthKey || currentMonthKey,
    monthSpend,
    capDollars,
    warnDollars,
    pctOfCap: capDollars > 0 ? Math.min(999, Math.round((monthSpend / capDollars) * 100)) : 0,
    byPlatform: normalizePlatformSpend(raw.byPlatform),
    tripped,
    latched: Boolean(raw.latched || (latchMatches && monthSpend < capDollars)),
    latchTrippedAt: latchMatches ? (capLatch.trippedAt || null) : null,
    warning80,
    syncIncomplete,
    isFloor: syncIncomplete,
    staleJobs,
    alertableStaleJobs,
    awaitingTodaySync,
    error: null,
    scopeNote,
  };
}

function matchesMonthLatch(capLatch, monthKey, capDollars) {
  return Boolean(capLatch && capLatch.monthKey === monthKey && Number(capLatch.capDollars) >= capDollars);
}

function buildPortfolio(lastRun, capLatch, todayEt, effectiveMode) {
  const raw = parseJsonObject(lastRun?.portfolio);
  const currentMonthKey = todayEt.slice(0, 7);
  const capDollars = toNum(raw?.capDollars) || MONTHLY_PORTFOLIO_CAP_DOLLARS;
  const warnDollars = toNum(raw?.warnDollars) || Math.round(capDollars * MONTHLY_PORTFOLIO_WARN_RATIO);
  const latchMatches = matchesMonthLatch(capLatch, currentMonthKey, capDollars);
  const scopeNote = scopeNoteForMode(effectiveMode);
  const priorMonth = Boolean(raw?.monthKey && raw.monthKey !== currentMonthKey);
  if (!raw || raw.error || priorMonth) {
    const error = raw?.error || (priorMonth ? `Last spend snapshot is from ${raw.monthKey}` : null);
    return buildUnavailablePortfolio({ currentMonthKey, capDollars, warnDollars, capLatch, latchMatches, error, scopeNote });
  }
  return buildLivePortfolio(raw, { currentMonthKey, capDollars, warnDollars, capLatch, latchMatches, scopeNote });
}

function clearAnchor(base) {
  return { ...base, stoppedAt: null, stopReason: null, restoreCeilingCents: null, appliedStopCents: null };
}

function mergeStopAnchor(prevState, campaign, effectiveMode) {
  const base = { ...ctrl.EMPTY_STATE, ...(parseJsonObject(prevState) || {}) };
  if (effectiveMode !== 'live') return base;
  if (campaign.budget_mode === 'base') return base.stopPending ? base : clearAnchor(base);
  if (campaign.budget_mode !== 'stop') return base;
  const anchor = parseJsonObject(parseJsonObject(campaign.metadata)?.route_fill_stop);
  if (!anchor) return base.stopPending ? base : clearAnchor(base);
  return {
    ...base,
    stoppedAt: anchor.stoppedAt || null,
    restoreCeilingCents: anchor.restoreCeilingCents || null,
    appliedStopCents: anchor.appliedStopCents || null,
  };
}

const centsToDollars = (cents) => (Number(cents) > 0 ? Number(cents) / 100 : null);

function buildRecoveryHold(campaign, state, effectiveMode, nowMs) {
  const effectiveBudgetMode = effectiveMode === 'shadow' && state.simulatedMode ? state.simulatedMode : campaign.budget_mode;
  const stoppedMs = state.stoppedAt ? Date.parse(state.stoppedAt) : NaN;
  const restoreCeilingDollars = centsToDollars(state.restoreCeilingCents);
  const appliedStopDollars = centsToDollars(state.appliedStopCents);
  const hasAnchor = Number.isFinite(stoppedMs) && restoreCeilingDollars != null && appliedStopDollars != null;
  const earliestMs = hasAnchor ? stoppedMs + ctrl.STOP_HOLD_MIN_MS : NaN;
  const remainingMs = hasAnchor ? Math.max(0, earliestMs - nowMs) : 0;
  const active = hasAnchor && remainingMs > 0;
  return {
    active,
    stoppedAt: hasAnchor ? new Date(stoppedMs).toISOString() : null,
    stopReason: state.stopReason || null,
    earliestRestoreAt: hasAnchor ? new Date(earliestMs).toISOString() : null,
    remainingMinutes: active ? Math.ceil(remainingMs / 60000) : 0,
    restoreCeilingDollars,
    appliedStopDollars,
    missingAnchor: effectiveBudgetMode === 'stop' && !hasAnchor && !state.stopPending,
  };
}

function resolveValidResetAt(metadata, todayEt) {
  const raw = parseJsonObject(metadata)?.cpa_guard_reset_at;
  return validDateOnly(raw) && raw <= todayEt ? raw : null;
}

function resolveCpaStatus(cpa, latchActive, hasRunEntry) {
  if (cpa?.tripped) return 'tripped';
  if (latchActive) return 'latched';
  if (cpa?.earlyZeroWinWarning) return 'warning_500';
  return hasRunEntry ? 'no_recorded_warning' : 'unavailable';
}

function resolveCpaTrigger(cpa, latchEntry, latchActive) {
  if (cpa?.trigger) return cpa.trigger;
  return latchActive ? (latchEntry.trigger || 'latched') : null;
}

const CPA_THRESHOLDS = Object.freeze({
  ceilingDollars: CPA_GUARD_MAX_COST_PER_WON_DOLLAR,
  zeroLeadStopDollars: CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS,
  earlyWarnDollars: CPA_GUARD_ZERO_WIN_WARN_DOLLARS,
  minSpendDollars: CPA_GUARD_MIN_SPEND_DOLLARS,
});

function isCpaLatchActive(latchEntry, resetAt) {
  return Boolean(latchEntry && (latchEntry.resetAt || null) === (resetAt || null));
}

function resolveCpaSpend(cpa, latchEntry, latchActive) {
  return toNum(cpa?.spend ?? (latchActive ? latchEntry?.spend : null));
}

function buildCpaGuardView(campaign, runEntry, cpaLatchMap, todayEt) {
  const resetAt = resolveValidResetAt(campaign.metadata, todayEt);
  const latchEntry = parseJsonObject(cpaLatchMap?.[String(campaign.id)]);
  const latchActive = isCpaLatchActive(latchEntry, resetAt);
  const cpa = parseJsonObject(runEntry?.cpa_guard);
  return {
    ...CPA_THRESHOLDS,
    status: resolveCpaStatus(cpa, latchActive, Boolean(runEntry)),
    spend: resolveCpaSpend(cpa, latchEntry, latchActive),
    qualifiedLeads: cpa?.qualifiedLeads ?? null,
    wonCustomers: cpa?.wonCustomers ?? null,
    costPerWon: toNum(cpa?.costPerWon),
    trigger: resolveCpaTrigger(cpa, latchEntry, latchActive),
    latched: Boolean(latchActive || cpa?.latched),
    trippedAt: latchActive ? (latchEntry.trippedAt || null) : null,
    resetAt,
  };
}

function hasVerifiedZipTargets(t) {
  return typeof t.add === 'number'
    && typeof t.remove === 'number'
    && toNum(t.current) === ctrl.EXPECTED_CORE_ZIP_COUNT;
}

function buildConfigView(runEntry) {
  const t = parseJsonObject(runEntry?.targets);
  if (!t) {
    return {
      ok: false, verified: false, stopEligible: false, searchVerified: false, nonSearch: false,
      currentZips: null, expectedZips: ctrl.EXPECTED_CORE_ZIP_COUNT,
      addZips: 0, removeZips: 0, unmappedZips: [], error: null,
    };
  }
  const searchVerified = Boolean(t.searchVerified);
  const stopEligible = Boolean(t.ok === true && searchVerified && !t.nonSearch);
  const zipsVerified = hasVerifiedZipTargets(t);
  const isStopShortcut = t.ok === true && !t.error && !t.nonSearch && !zipsVerified;
  return {
    ok: stopEligible && zipsVerified,
    verified: !isStopShortcut,
    stopEligible,
    searchVerified,
    nonSearch: Boolean(t.nonSearch),
    currentZips: toNum(t.current),
    expectedZips: ctrl.EXPECTED_CORE_ZIP_COUNT,
    addZips: Number(t.add || 0),
    removeZips: Number(t.remove || 0),
    unmappedZips: Array.isArray(t.unmapped) ? t.unmapped : [],
    error: t.error || null,
  };
}

function buildCampaignCapacity(runEntry) {
  return {
    openStops: toNum(runEntry?.open_stops),
    staffedCapacity: toNum(runEntry?.staffed_capacity),
    bookedStops: toNum(runEntry?.booked_stops),
    sundayOpen: toNum(runEntry?.sunday_open),
    status: runEntry?.capacity_status || 'unknown',
  };
}

function buildCampaignDecision(runEntry) {
  return {
    action: runEntry?.action || null,
    budgetMode: runEntry?.budget_mode ?? null,
    reason: runEntry?.reason || null,
    push: parseJsonObject(runEntry?.push),
    pushSkipped: runEntry?.push_skipped || null,
  };
}

function buildCampaignView(campaign, { runById, stateBucket, cpaLatchMap, effectiveMode, todayEt, nowMs }) {
  const line = routeLineOf(campaign);
  const runEntry = runById.get(String(campaign.id)) || null;
  const state = mergeStopAnchor(stateBucket?.[String(campaign.id)], campaign, effectiveMode);
  return {
    id: String(campaign.id),
    campaignName: campaign.campaign_name,
    platformCampaignId: campaign.platform_campaign_id || null,
    line,
    servingStatus: campaign.status,
    pausedInGoogle: campaign.status !== 'active',
    budgetMode: campaign.budget_mode || null,
    dailyBudgetBase: toNum(campaign.daily_budget_base),
    dailyBudgetCurrent: toNum(campaign.daily_budget_current),
    maxClickDollars: ctrl.CPC_CAPS_BY_LINE[line] ?? ctrl.CPC_CAPS_BY_LINE.pest,
    cpaCeilingDollars: CPA_GUARD_MAX_COST_PER_WON_DOLLAR,
    capacity: buildCampaignCapacity(runEntry),
    decision: buildCampaignDecision(runEntry),
    config: buildConfigView(runEntry),
    stopPending: Boolean(state.stopPending),
    lowStreak: {
      count: Number(state.lowStreak || 0),
      firstLowAt: state.firstLowAt || null,
      firstLowDateEt: state.firstLowDateEt || null,
      neededChecks: 2,
    },
    recoveryHold: buildRecoveryHold(campaign, state, effectiveMode, nowMs),
    cpaGuard: buildCpaGuardView(campaign, runEntry, cpaLatchMap, todayEt),
    ownerHold: activeOwnerHold(campaign.metadata, todayEt),
  };
}

function buildCapacityPool(campaigns) {
  const withCap = campaigns.filter((c) => c.capacity.openStops != null && c.capacity.staffedCapacity != null);
  const thresholds = { stopThreshold: ctrl.STOP_OPEN_STOPS_THRESHOLD, runThreshold: ctrl.RUN_OPEN_STOPS_THRESHOLD };
  if (!withCap.length) {
    return { sharedPool: false, staffedCapacity: null, bookedStops: null, openStops: null, sundayOpen: null, status: 'unknown', ...thresholds };
  }
  const first = withCap[0].capacity;
  const allSame = withCap.every((c) => (
    c.capacity.openStops === first.openStops
    && c.capacity.staffedCapacity === first.staffedCapacity
    && c.capacity.bookedStops === first.bookedStops
    && c.capacity.sundayOpen === first.sundayOpen
  ));
  if (!allSame) {
    return { sharedPool: false, staffedCapacity: null, bookedStops: null, openStops: null, sundayOpen: null, status: 'per_line', ...thresholds };
  }
  return {
    sharedPool: true,
    staffedCapacity: first.staffedCapacity,
    bookedStops: first.bookedStops,
    openStops: first.openStops,
    sundayOpen: first.sundayOpen,
    status: first.status,
    ...thresholds,
  };
}

function resolveShadowMode(c, prevMode) {
  if (c.budget_mode === 'base' || c.budget_mode === 'stop') return c.budget_mode;
  return prevMode || 'base';
}

function didShadowRunChange(run, prevStates) {
  let changed = false;
  for (const c of run.campaigns || []) {
    const cid = String(c.campaign_id || c.line || '');
    const prev = prevStates.get(cid);
    const mode = resolveShadowMode(c, prev?.mode);
    const guardTripped = Boolean(c.cpa_guard?.tripped) || Boolean(c.monthly_cap_guard?.tripped);
    const sig = `${mode}|${guardTripped ? 1 : 0}`;
    const transitioned = prev === undefined ? (mode === 'stop' || guardTripped) : prev.sig !== sig;
    if (transitioned) changed = true;
    prevStates.set(cid, { mode, sig });
  }
  return changed;
}

function formatRecentShadowRun(r) {
  return {
    at: r.at,
    tick: r.tick || null,
    campaigns: (r.campaigns || []).map((c) => ({
      line: c.line || null,
      status: c.status || null,
      budgetMode: c.budget_mode ?? null,
      openStops: toNum(c.open_stops),
      staffedCapacity: toNum(c.staffed_capacity),
      configOk: Boolean(c.targets?.ok),
    })),
  };
}

function buildWatchOnlySummary(historyRows, nowMs) {
  const retainedRuns = (historyRows || []).length;
  const cutoffMs = nowMs - SHADOW_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const shadowRuns = (historyRows || []).filter((entry) => {
    const ms = entry?.mode === 'shadow' && entry.at ? Date.parse(entry.at) : NaN;
    return Number.isFinite(ms) && ms >= cutoffMs;
  });
  const prevSignatures = new Map();
  let wouldChangeCount = 0;
  for (const run of shadowRuns) {
    if (didShadowRunChange(run, prevSignatures)) wouldChangeCount += 1;
  }
  const truncated = retainedRuns >= HISTORY_RETENTION_LIMIT;
  return {
    windowDays: SHADOW_WINDOW_DAYS,
    totalChecks: shadowRuns.length,
    wouldChangeCount,
    retainedRuns,
    maxRetainedRuns: HISTORY_RETENTION_LIMIT,
    truncated,
    oldestAt: shadowRuns[0]?.at || null,
    coverageLabel: truncated ? `Recent watch-only (last ${HISTORY_RETENTION_LIMIT} runs)` : `Watch-only (${SHADOW_WINDOW_DAYS}d)`,
    recentRuns: shadowRuns.slice(-10).reverse().map(formatRecentShadowRun),
  };
}

function formatBudgetChanges(rows) {
  return (rows || []).map((r) => ({
    campaignId: r.campaign_id ? String(r.campaign_id) : null,
    campaignName: r.campaign_name || null,
    previousMode: r.previous_mode || null,
    newMode: r.new_mode || null,
    previousBudget: toNum(r.previous_budget),
    newBudget: toNum(r.new_budget),
    reason: r.reason || null,
    trigger: r.trigger || null,
    googleAdsUpdated: Boolean(r.google_ads_updated),
    createdAt: isoOrNull(r.created_at),
  }));
}

function buildWindow(lastRun) {
  const dates = Array.isArray(lastRun?.dates) ? lastRun.dates : [];
  return {
    tick: lastRun?.tick || null,
    at: lastRun?.at || null,
    dates,
    startDate: dates[0] || null,
    endDate: dates.length ? dates[dates.length - 1] : null,
    error: lastRun?.error || null,
  };
}

async function loadRouteFillData(conn) {
  const [settingsRows, jobRow, campaignRows, budgetLogRows] = await Promise.all([
    conn('system_settings').whereIn('key', SETTING_KEYS).select('key', 'value'),
    conn('job_health')
      .where({ job_name: JOB_NAME })
      .select('job_name', 'last_status', 'last_started_at', 'last_finished_at', 'last_success_at', 'last_error', 'consecutive_failures')
      .first(),
    conn('ad_campaigns')
      .where('platform', 'google_ads')
      .whereIn('status', ['active', 'paused'])
      .select('id', 'campaign_name', 'platform_campaign_id', 'status', 'budget_mode', 'daily_budget_base', 'daily_budget_current', 'metadata'),
    conn('ad_budget_log as l')
      .join('ad_campaigns as c', 'c.id', 'l.campaign_id')
      .where('c.platform', 'google_ads')
      .where('l.google_ads_updated', true)
      .orderBy('l.created_at', 'desc')
      .limit(RECENT_BUDGET_LOG_LIMIT)
      .select(
        'l.campaign_id', 'l.created_at', 'l.campaign_name', 'l.previous_mode', 'l.new_mode',
        'l.previous_budget', 'l.new_budget', 'l.reason', 'l.trigger', 'l.google_ads_updated',
      ),
  ]);
  return { settings: new Map((settingsRows || []).map((r) => [r.key, r.value])), jobRow, campaignRows, budgetLogRows };
}

function sortRouteCampaigns(campaignRows) {
  return (campaignRows || [])
    .filter((c) => routeLineOf(c))
    .sort((a, b) => (
      ROUTE_LINES.indexOf(routeLineOf(a)) - ROUTE_LINES.indexOf(routeLineOf(b))
      || String(a.campaign_name || '').localeCompare(String(b.campaign_name || ''))
    ));
}

async function buildRouteFillStatus({ now = new Date(), conn = db } = {}) {
  const [nowMs, todayEt] = [now.getTime(), etDateString(now)];
  const { settings, jobRow, campaignRows, budgetLogRows } = await loadRouteFillData(conn);
  const lastRun = parseJsonObject(settings.get(LAST_KEY));
  const rawState = parseJsonObject(settings.get(STATE_KEY)) || {};
  const historyRows = parseJsonArray(settings.get(HISTORY_KEY));
  const cpaLatchMap = parseJsonObject(settings.get(CPA_LATCH_KEY)) || {};
  const capLatch = parseJsonObject(settings.get(CAP_LATCH_KEY));

  const gates = resolveGates(lastRun);
  const health = buildHealth(jobRow, lastRun, nowMs);
  const stateBucket = parseJsonObject(rawState[gates.effectiveMode]) || {};
  const runById = new Map((lastRun?.campaigns || []).map((c) => [String(c.campaign_id), c]));
  const campaigns = sortRouteCampaigns(campaignRows).map((c) => buildCampaignView(c, {
    runById, stateBucket, cpaLatchMap, effectiveMode: gates.effectiveMode, todayEt, nowMs,
  }));

  return {
    generatedAt: now.toISOString(),
    status: resolveTopStatus(lastRun, health, gates),
    gates,
    health,
    window: buildWindow(lastRun),
    capacityPool: buildCapacityPool(campaigns),
    portfolio: buildPortfolio(lastRun, capLatch, todayEt, gates.effectiveMode),
    campaigns,
    watchOnlySummary: buildWatchOnlySummary(historyRows, nowMs),
    recentBudgetChanges: formatBudgetChanges(budgetLogRows),
    thresholds: {
      stopOpenStops: ctrl.STOP_OPEN_STOPS_THRESHOLD, runOpenStops: ctrl.RUN_OPEN_STOPS_THRESHOLD,
      cpaZeroLeadStopDollars: CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS, cpaEarlyWarnDollars: CPA_GUARD_ZERO_WIN_WARN_DOLLARS,
      cpaMinSpendDollars: CPA_GUARD_MIN_SPEND_DOLLARS, cpaMaxCostPerWonDollars: CPA_GUARD_MAX_COST_PER_WON_DOLLAR,
      monthlyCapDollars: MONTHLY_PORTFOLIO_CAP_DOLLARS, monthlyWarnDollars: Math.round(MONTHLY_PORTFOLIO_CAP_DOLLARS * MONTHLY_PORTFOLIO_WARN_RATIO),
      expectedCoreZips: ctrl.EXPECTED_CORE_ZIP_COUNT, cpcCapsByLine: ctrl.CPC_CAPS_BY_LINE,
    },
  };
}

module.exports = { STALE_AFTER_MS, SHADOW_WINDOW_DAYS, PORTFOLIO_SCOPE_NOTE, buildRouteFillStatus };
