'use strict';

/**
 * Time-boxed 14-day Ad Filler dry-run recap for the existing 5:30 AM Morning Ops email
 * (owner 2026-12-20: Dec 21, 2026 – Jan 4, 2027, $0, zero Google Ads API calls, fail-soft).
 */
const logger = require('../logger');
const { etDateString } = require('../../utils/datetime-et');
const { EXPECTED_CORE_ZIP_COUNT } = require('./route-fill-controller');

const AD_FILLER_RECAP_START = '2026-12-21';
const AD_FILLER_RECAP_END = '2027-01-04';
const LAST_KEY = 'ads.route_fill.last';
const HISTORY_KEY = 'ads.route_fill.history';
const STALE_AFTER_HOURS = 6;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function parseJsonValue(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function dayIndexUtc(ymd) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  return Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d)
    ? Math.floor(Date.UTC(y, m - 1, d) / 86400000)
    : NaN;
}

function adFillerRecapDayNumber(todayEt) {
  if (!todayEt || todayEt < AD_FILLER_RECAP_START || todayEt > AD_FILLER_RECAP_END) return null;
  const start = dayIndexUtc(AD_FILLER_RECAP_START);
  const end = dayIndexUtc(AD_FILLER_RECAP_END);
  const curr = dayIndexUtc(todayEt);
  if (!Number.isFinite(curr) || curr < start || curr > end) return null;
  return { day: curr - start + 1, total: end - start + 1 };
}

function shortMonthDay(ymd) {
  const parts = String(ymd || '').split('-').map(Number);
  if (parts.length !== 3 || !MONTHS[parts[1] - 1] || !parts[2]) return String(ymd || '');
  return `${MONTHS[parts[1] - 1]} ${parts[2]}`;
}

function lineLabel(c) {
  if (c?.line === 'pest') return 'Pest';
  if (c?.line === 'lawn') return 'Lawn';
  return String(c?.campaign_name || c?.line || 'Campaign');
}

function isEmergencyStopCampaign(c) {
  return Boolean(
    (c && c.cpa_guard && c.cpa_guard.tripped)
    || (c && c.monthly_cap_guard && c.monthly_cap_guard.tripped)
    || (c && c.push && c.push.paused)
  );
}

function plannedActionWord(c, isLive) {
  if (c?.budget_mode === 'base') return isLive ? 'run' : 'would run';
  if (c?.budget_mode === 'stop') {
    const word = isEmergencyStopCampaign(c) ? 'pause' : 'throttle';
    return isLive ? word : `would ${word}`;
  }
  if (c?.action === 'base') return 'blocked';
  return isLive ? 'hold' : 'would hold';
}

function actualStatusLabel(c) {
  const push = c && c.push;
  if (push && push.attempted && push.ok && push.paused) return 'paused';
  const base = (c && c.status) || 'unknown';
  if (push && push.attempted && push.ok === false) return `${base}, push failed`;
  const skipped = c && c.push_skipped;
  if (skipped && skipped !== 'no_change' && skipped !== 'hold') return `${base}, skipped`;
  return base;
}

function formatWindowRange(dates) {
  if (!Array.isArray(dates) || !dates.length) return '';
  return ` (${shortMonthDay(dates[0])}–${shortMonthDay(dates[dates.length - 1])})`;
}

function formatCapacityLine(lastRun, campaigns) {
  const withCap = campaigns.filter((c) => Number.isFinite(Number(c?.staffed_capacity)) && Number.isFinite(Number(c?.open_stops)));
  const range = formatWindowRange(lastRun?.dates);
  if (!withCap.length) return `14-day room${range}: unavailable (check Ads page)`;
  const first = withCap[0];
  const allSame = withCap.every((c) => (
    Number(c.staffed_capacity) === Number(first.staffed_capacity)
    && Number(c.booked_stops) === Number(first.booked_stops)
    && Number(c.open_stops) === Number(first.open_stops)
    && Number(c.sunday_open || 0) === Number(first.sunday_open || 0)
  ));
  if (allSame) {
    const sun = Number(first.sunday_open || 0);
    const sunNote = sun > 0 ? ` · ${sun} unstaffed Sun` : '';
    return `14-day room${range}: ${Number(first.booked_stops || 0)} booked / ${Number(first.staffed_capacity)} staffed -> ${Number(first.open_stops)} open slots${sunNote}`;
  }
  const parts = withCap.map((c) => `${lineLabel(c)} ${Number(c.booked_stops || 0)}/${Number(c.staffed_capacity)} (${Number(c.open_stops)} open)`);
  return `14-day room${range}: ${parts.join(' · ')}`;
}

function formatDecisionsLine(lastRun, campaigns, isLive) {
  if (!campaigns.length) {
    return lastRun?.error
      ? 'Decisions: unavailable (last run failed — open Ads page)'
      : 'Decisions: no route-fill campaigns configured';
  }
  const parts = campaigns.map((c) => `${lineLabel(c)}: ${plannedActionWord(c, isLive)} (actual: ${actualStatusLabel(c)})`);
  return `Decisions: ${parts.join(' · ')}`;
}

function historyCampaignState(c) {
  if (!c || (c.targets && c.targets.ok === false) || (c.push && c.push.ok === false)) return 'error';
  if (c.budget_mode === 'base') return 'run';
  if (c.budget_mode === 'stop') return isEmergencyStopCampaign(c) ? 'pause' : 'throttle';
  return 'hold';
}

function classifyHistoryRow(row) {
  const camps = Array.isArray(row?.campaigns) ? row.campaigns : [];
  if (!camps.length) return 'error';
  const states = camps.map(historyCampaignState);
  if (states.includes('error')) return 'error';
  const modes = new Set(states);
  return modes.size > 1 ? 'mixed' : [...modes][0];
}

function summarizeHistory24h(history, nowMs) {
  const list = Array.isArray(history) ? history : [];
  const cutoff = nowMs - 24 * 3600 * 1000;
  const counts = { run: 0, hold: 0, throttle: 0, pause: 0, mixed: 0, error: 0 };
  let runs = 0;
  for (const row of list) {
    const atMs = Date.parse(row?.at || '');
    if (!Number.isFinite(atMs) || atMs < cutoff || atMs > nowMs + 5 * 60 * 1000) continue;
    runs += 1;
    counts[classifyHistoryRow(row)] += 1;
  }
  if (runs === 0) return 'Last 24h: 0 checks recorded';
  const extras = [
    ...(counts.pause > 0 ? [`${counts.pause} pause`] : []),
    ...(counts.mixed > 0 ? [`${counts.mixed} mixed`] : []),
    ...(counts.error > 0 ? [`${counts.error} failed`] : []),
  ];
  const suffix = extras.length ? `, ${extras.join(', ')}` : '';
  return `Last 24h: ${runs} check${runs === 1 ? '' : 's'} (${counts.run} run, ${counts.hold} hold, ${counts.throttle} throttle${suffix})`;
}

function campaignHasIssue(c) {
  if (!c) return false;
  return Boolean(
    (c.push && c.push.ok === false)
    || (c.targets && c.targets.ok === false)
    || (c.cpa_guard && c.cpa_guard.tripped)
    || (c.monthly_cap_guard && c.monthly_cap_guard.tripped)
  );
}

function hasFullZipVerification(c) {
  const t = c && c.targets;
  const zipsOk = Array.isArray(c && c.zips) && c.zips.length === EXPECTED_CORE_ZIP_COUNT;
  return Boolean(t && t.ok === true && zipsOk && Number(t.current) === EXPECTED_CORE_ZIP_COUNT && Number(t.add || 0) === 0 && Number(t.remove || 0) === 0);
}

function formatSafetyLabel(lastRun, campaigns) {
  const p = lastRun && lastRun.portfolio;
  const portfolioBad = Boolean(p && (p.tripped || p.error || p.syncIncomplete));
  if (lastRun?.error || portfolioBad || campaigns.some(campaignHasIssue)) {
    return 'Safety: attention needed (open Ads page)';
  }
  if (!campaigns.length || !campaigns.every((c) => c && c.targets && c.targets.ok === true)) {
    return 'Safety: verification unavailable (open Ads page)';
  }
  if (campaigns.every(hasFullZipVerification)) return 'Safety: 32 ZIPs & settings OK';
  return 'Safety: settings OK (32-ZIP check skipped)';
}

function formatSafetyAndSpend(lastRun, campaigns) {
  const safety = formatSafetyLabel(lastRun, campaigns);
  const p = lastRun && lastRun.portfolio;
  const spend = Number(p && p.monthSpend);
  const cap = Number(p && p.capDollars);
  const spendPart = Number.isFinite(spend) && Number.isFinite(cap)
    ? ` · Month spend (all channels): $${spend.toFixed(2)} / $${Math.round(cap).toLocaleString('en-US')}`
    : '';
  return `${safety}${spendPart}`;
}

function resolveModeLabel(lastRun) {
  if (lastRun?.mode === 'live') return 'LIVE';
  if (lastRun?.mode === 'shadow') return 'dry-run (read-only)';
  return 'unknown';
}

function formatAdFillerRecap({ lastRun, history = [], nowDate = new Date() } = {}) {
  const todayEt = etDateString(nowDate);
  const dayInfo = adFillerRecapDayNumber(todayEt);
  if (!dayInfo) return [];
  if (!lastRun || typeof lastRun !== 'object') {
    return [
      `Mode: unknown · Day ${dayInfo.day} of ${dayInfo.total} (auto-ends Jan 4)`,
      'Status: no Ad Filler check recorded yet (check Ads page)',
    ];
  }
  const isLive = lastRun.mode === 'live';
  const modeLabel = resolveModeLabel(lastRun);
  const nowMs = nowDate.getTime();
  const atMs = Date.parse(lastRun.at || '');
  const ageHours = Number.isFinite(atMs) ? Math.floor(Math.max(0, nowMs - atMs) / 3600000) : NaN;
  const staleNote = !Number.isFinite(ageHours) || ageHours >= STALE_AFTER_HOURS
    ? ` · Last check stale (${Number.isFinite(ageHours) ? `${ageHours}h ago` : 'unknown time'})`
    : '';
  const campaigns = Array.isArray(lastRun.campaigns) ? lastRun.campaigns : [];
  return [
    `Mode: ${modeLabel} · Day ${dayInfo.day} of ${dayInfo.total} (auto-ends Jan 4)${staleNote}`,
    formatCapacityLine(lastRun, campaigns),
    formatDecisionsLine(lastRun, campaigns, isLive),
    `${summarizeHistory24h(history, nowMs)} · ${formatSafetyAndSpend(lastRun, campaigns)}`,
  ];
}

async function loadAdFillerRecapLines(conn, nowDate = new Date()) {
  if (!adFillerRecapDayNumber(etDateString(nowDate))) return [];
  try {
    const rows = await conn('system_settings')
      .whereIn('key', [LAST_KEY, HISTORY_KEY])
      .select('key', 'value');
    const byKey = new Map((rows || []).map((r) => [r.key, parseJsonValue(r.value)]));
    const lastRun = byKey.get(LAST_KEY);
    const history = Array.isArray(byKey.get(HISTORY_KEY)) ? byKey.get(HISTORY_KEY) : [];
    return formatAdFillerRecap({ lastRun, history, nowDate });
  } catch (err) {
    logger.warn(`[morning-ops-audit] ad filler recap skipped (${err?.code || err?.name || 'error'})`);
    return [];
  }
}

module.exports = {
  AD_FILLER_RECAP_START,
  AD_FILLER_RECAP_END,
  STALE_AFTER_HOURS,
  adFillerRecapDayNumber,
  formatAdFillerRecap,
  loadAdFillerRecapLines,
};
