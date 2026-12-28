/**
 * Independent read-only Portfolio Spend Watch across Google Ads (all types), Google LSA, and Meta Ads.
 * Runs on every 2-hour tick regardless of GATE_ADS_ROUTE_FILL_LIVE, route-fill campaign count, or holds.
 */
const logger = require('../logger');
const { etDateString, etParts } = require('../../utils/datetime-et');
const { raiseAdminAlert } = require('../admin-alert-compose');
const episodes = require('../admin-alert-episodes');
const db = require('../../models/db');

const MONTHLY_PORTFOLIO_CAP_DOLLARS = 4500;
const MONTHLY_PORTFOLIO_WARN_RATIO = 0.8;
const PORTFOLIO_PLATFORMS = ['google_ads', 'google_lsa', 'facebook'];
const CAP_LATCH_KEY = 'ads.route_fill.cap_latch';
const SPEND_SYNC_MAX_AGE_MS = 26 * 60 * 60 * 1000;
const DAILY_SYNC_COMPLETE_HOUR_ET = 7;
const SYNC_JOBS_BY_PLATFORM = {
  google_ads: ['google-ads-sync'],
  google_lsa: ['google-lsa-sync'],
  facebook: ['meta-ads-campaigns', 'meta-ads-performance'],
};
const fmtDollars = (n) => (Number.isInteger(Number(n) || 0) ? String(Number(n) || 0) : (Number(n) || 0).toFixed(2));

function parseJsonObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try { const p = JSON.parse(raw); return p && typeof p === 'object' && !Array.isArray(p) ? p : null; } catch { return null; }
}

async function checkSpendSyncHealth(conn, campaigns, now) {
  const expected = [...new Set((campaigns || []).map((c) => c.platform).filter((p) => SYNC_JOBS_BY_PLATFORM[p]))]
    .flatMap((p) => SYNC_JOBS_BY_PLATFORM[p]);
  if (!expected.length) return { staleJobs: [], alertableStaleJobs: [], awaitingTodaySync: [] };
  const rows = await conn('job_health').whereIn('job_name', expected).select('job_name', 'last_status', 'last_success_at');
  const byName = new Map((rows || []).map((r) => [r.job_name, r]));
  const [nowMs, todayEt, hourEt] = [now.getTime(), etDateString(now), etParts(now).hour];
  const [alertableStaleJobs, awaitingTodaySync, staleJobs] = [[], [], []];
  for (const name of expected) {
    const row = byName.get(name);
    const okMs = row?.last_success_at ? new Date(row.last_success_at).getTime() : NaN;
    if (!row || row.last_status === 'failed' || !Number.isFinite(okMs) || nowMs - okMs > SPEND_SYNC_MAX_AGE_MS) {
      alertableStaleJobs.push(name);
      staleJobs.push(name);
    } else if (row.last_status !== 'success') {
      staleJobs.push(name);
    } else if (hourEt >= DAILY_SYNC_COMPLETE_HOUR_ET && etDateString(new Date(okMs)) < todayEt) {
      awaitingTodaySync.push(name);
      staleJobs.push(name);
    }
  }
  return { staleJobs, alertableStaleJobs, awaitingTodaySync };
}

async function readCapLatch(conn, monthKey, capDollars) {
  try {
    const latch = parseJsonObject((await conn('system_settings').where({ key: CAP_LATCH_KEY }).first())?.value);
    return Boolean(latch && latch.monthKey === monthKey && Number(latch.capDollars) >= capDollars);
  } catch { return false; }
}

async function writeCapLatch(conn, payload, now) {
  try {
    const value = JSON.stringify({ ...payload, trippedAt: now.toISOString() });
    await conn('system_settings')
      .insert({ key: CAP_LATCH_KEY, value, category: 'ads', description: 'Latched monthly portfolio ad spend cap trip' })
      .onConflict('key').merge({ value, updated_at: now });
  } catch (err) { logger.error(`[ads-portfolio-watch] failed to persist ${CAP_LATCH_KEY}: ${err.message}`); }
}

function sumSpendByPlatform(spendRows, platformById) {
  const cents = { google_ads: 0, google_lsa: 0, facebook: 0 };
  let totalCents = 0;
  for (const row of spendRows || []) {
    const rowCents = Math.round((Number(row.cost) || 0) * 100);
    totalCents += rowCents;
    const p = platformById.get(row.campaign_id);
    if (p && p in cents) cents[p] += rowCents;
  }
  return { totalCents, byPlatform: { google_ads: cents.google_ads / 100, google_lsa: cents.google_lsa / 100, facebook: cents.facebook / 100 } };
}

/** Evaluates month-to-date portfolio spend across Google Ads, LSA, and Meta, plus sync freshness and monthly latch. */
async function evaluatePortfolioSpend(conn, { now = new Date(), capDollars = MONTHLY_PORTFOLIO_CAP_DOLLARS } = {}) {
  const todayEt = etDateString(now);
  const monthKey = todayEt.slice(0, 7);
  const [capCents, warnCents] = [Math.round(capDollars * 100), Math.round(capDollars * 100 * MONTHLY_PORTFOLIO_WARN_RATIO)];
  const campaigns = await conn('ad_campaigns').whereIn('platform', PORTFOLIO_PLATFORMS).select('id', 'platform', 'status', 'campaign_type');
  const ids = (campaigns || []).map((c) => c.id).filter(Boolean);
  const latchActive = await readCapLatch(conn, monthKey, capDollars);
  const [spendRows, health] = ids.length
    ? await Promise.all([
      conn('ad_performance_daily').whereIn('campaign_id', ids).where('date', '>=', `${monthKey}-01`).where('date', '<=', todayEt).select('campaign_id', 'cost'),
      checkSpendSyncHealth(conn, campaigns, now),
    ])
    : [[], { staleJobs: [], alertableStaleJobs: [], awaitingTodaySync: [] }];
  const { totalCents, byPlatform } = sumSpendByPlatform(spendRows, new Map((campaigns || []).map((c) => [c.id, c.platform])));
  const [monthSpend, rawTripped] = [totalCents / 100, totalCents >= capCents];
  if (rawTripped && !latchActive) await writeCapLatch(conn, { monthKey, capDollars, monthSpend }, now);
  return {
    monthKey, monthSpend, capDollars, warnDollars: warnCents / 100, byPlatform,
    tripped: rawTripped || latchActive, latched: latchActive && !rawTripped,
    warning80: totalCents >= warnCents, syncIncomplete: health.staleJobs.length > 0, ...health,
  };
}

function capAlertOutcome(liveGateOn, pauseSummary) {
  if (pauseSummary?.failed > 0) return 'pause_failed';
  if (liveGateOn && pauseSummary?.paused > 0) return 'paused';
  return liveGateOn ? 'none_to_pause' : 'manual';
}

function capAlertWhy(portfolio, { liveGateOn, pauseSummary }) {
  const [spend, cap] = [fmtDollars(portfolio.monthSpend), fmtDollars(portfolio.capDollars)];
  const outcome = capAlertOutcome(liveGateOn, pauseSummary);
  if (outcome === 'pause_failed') return `Total ad spend hit $${spend} of $${cap}, auto-pause failed on a Route Fill campaign.`;
  if (outcome === 'paused') return `Total ad spend hit $${spend} of $${cap}, Route Fill paused, LSA and Meta continue separately.`;
  if (outcome === 'none_to_pause') return `Total ad spend hit $${spend} of $${cap}, no Route Fill ads to pause, review LSA and Meta.`;
  return `Total ad spend hit $${spend} of $${cap}, auto-pause is off so pause campaigns manually.`;
}

const ALERT_BASE = Object.freeze({ area: 'Leads', severity: 'needs-you', who: 'person', link: '/admin/ppc?tab=route-fill' });
async function emitAlertSafe(fields, opts, label) {
  const spec = { ...ALERT_BASE, ...fields };
  try { return await raiseAdminAlert('lead', spec, { ...opts, bell: true }); } catch (err) {
    logger.warn(`[ads-portfolio-watch] ${label} alert failed: ${err.message}`);
    return null;
  }
}

// One open alert a month for everything wrong with ad spend (owner 2026-12-24): the cap, a campaign over its cost limit,
// a campaign with no wins. It rings again only for a problem, or a pause outcome, it did not show before: each one leaves
// its own mark on the row, and a refresh keeps the marks already there, so one that comes and goes rings once.
const shownMark = (key) => `shown:${key}`;
async function raiseSpendAlert(issues, monthKey, metadata) {
  const [first, ...rest] = issues;
  const spec = rest.length
    ? { action: `Ad spend: ${issues.length} problems`, why: `Check ${[...new Set(issues.map((i) => i.short))].join(', ')}.` }
    : { action: first.action, why: first.why };
  const itemKeys = issues.map((i) => i.key);
  await emitAlertSafe({ ...spec, subject: { type: 'check', id: 'ad-spend' }, doneWhen: 'review_ads_spend' }, {
    dedupeKey: `ads-spend:${monthKey}`, refreshOnDedupe: true, bumpOnRefresh: true,
    ringOnRefresh: (_row, meta) => itemKeys.some((key) => !meta?.[shownMark(key)]),
    metadata: { ...metadata, itemKeys, ...Object.fromEntries(itemKeys.map((key) => [shownMark(key), true])) }, ...(rest.length ? { detail: issues.map((i) => i.why).join('\n') } : {}),
  }, 'spend');
}

function capIssue(portfolio, run) {
  if (!portfolio.tripped) return [];
  return [{ key: `cap:${capAlertOutcome(run.liveGateOn, run.pauseSummary)}`, short: 'the monthly cap', action: 'Monthly ad spend cap reached', why: capAlertWhy(portfolio, run) }];
}

// One open stale-sync alert: today's replaces the days before it, and every one closes once the sync has run again.
const STALE_SYNC_PREFIX = 'ads-portfolio:spend-sync-stale:';
async function settleStaleSync(known, todayEt, now) {
  const todayKey = `${STALE_SYNC_PREFIX}${todayEt}`;
  const stale = known.alertableStaleJobs?.length > 0;
  if (stale) {
    const raised = await emitAlertSafe({ action: 'Ad spend sync is stale', why: 'Spend data is over 26 hours old so monthly cap tracking is incomplete and ad raises are blocked.', subject: { type: 'check', id: 'portfolio-spend-sync' }, doneWhen: 'check_ads_sync' }, { dedupeKey: todayKey, metadata: { staleJobs: known.alertableStaleJobs } }, 'stale sync');
    if (!raised) return;
  } else if (known.syncIncomplete !== false) return;
  try {
    const open = await episodes.openAdminAlertKeys(db, STALE_SYNC_PREFIX);
    await episodes.closeAdminAlertKeys(db, open.filter((key) => !stale || key !== todayKey), 'check_ads_sync',
      { now, resolution: stale ? 'Replaced by a newer alert' : 'The ad spend sync ran again' });
  } catch (err) {
    logger.warn(`[ads-portfolio-watch] stale sync close failed: ${err.message}`);
  }
}

/** Truthful owner alerts: one for spend problems (the 100% cap plus the caller's `issues`), the 80% warning, and a stale spend sync (>26h / failed). */
async function notifyPortfolioSpend(portfolio, { liveGateOn = false, pauseSummary = null, now = new Date(), issues = [] } = {}) {
  // A cap that could not be read still lets the campaign problems through.
  const known = portfolio && !portfolio.error ? portfolio : {};
  const [todayEt, monthKey] = [etDateString(now), known.monthKey || etDateString(now).slice(0, 7)];
  const spendMeta = { monthSpend: known.monthSpend, capDollars: known.capDollars, byPlatform: known.byPlatform };
  const problems = [...capIssue(known, { liveGateOn, pauseSummary }), ...issues];
  if (problems.length) await raiseSpendAlert(problems, monthKey, { ...spendMeta, pauseSummary });
  if (known.warning80 && !known.tripped) {
    await emitAlertSafe({ action: 'Monthly ad spend reached 80 percent of cap', why: `Combined Google, LSA, and Meta spend reached $${fmtDollars(known.monthSpend)} of the $${fmtDollars(known.capDollars)} monthly limit.`, subject: { type: 'check', id: 'portfolio-spend-80' }, doneWhen: 'review_ads_spend' }, { dedupeKey: `ads-portfolio:spend-80:${monthKey}`, metadata: spendMeta }, '80% warning');
  }
  await settleStaleSync(known, todayEt, now);
}

module.exports = {
  MONTHLY_PORTFOLIO_CAP_DOLLARS, MONTHLY_PORTFOLIO_WARN_RATIO, PORTFOLIO_PLATFORMS,
  CAP_LATCH_KEY, SPEND_SYNC_MAX_AGE_MS, DAILY_SYNC_COMPLETE_HOUR_ET,
  evaluatePortfolioSpend, notifyPortfolioSpend,
};
