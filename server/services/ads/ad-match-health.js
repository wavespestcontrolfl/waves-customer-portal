'use strict';

/**
 * Daily sent-vs-received ad conversion match & unknown-source lead check (7:25 AM ET).
 * Compares Google Data Manager + Meta CAPI uploads vs. platform counts and tracks
 * 14-day unknown-source lead share. Issues route to Claude's engineering queue.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, addETDays, parseETDateTime } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { getCustomer } = require('./google-ads');
const { errorText, hasCredentials } = require('./google-ads-config');
const { isInternalTestContact } = require('../internal-test-customers');
const { scopeToProspects } = require('../lead-statuses');
const { cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { saveHealthSnapshot, syncEngineeringDigest } = require('./health-check-helpers');

const DIGEST_KEY = 'ads-match-health';
const SETTINGS_KEY = 'ads.ad_match_health.latest';
const LINK = '/admin/ppc';
const GRAPH = 'https://graph.facebook.com';
const MAX_META_PAGES = 10;
const DETAIL_MAX_CHARS = 2000;
const MIN_SENT_FOR_DROP = 3;
const LOW_MATCH_RATIO = 0.7;
const HIGH_MATCH_RATIO = 1.8;
const MIN_RECEIVED_FOR_OVERCOUNT = 5;
const MIN_LEADS_FOR_UNKNOWN_ALERT = 10;
const UNKNOWN_PCT_THRESHOLD = 25;
const UNKNOWN_NAMES = new Set(['', 'unknown', '(unknown)', 'other']);

const GOOGLE_ACTION_CONFIG = [
  { conversionType: 'qualified_lead', actionName: () => process.env.GOOGLE_ADS_DM_QUALIFIED_LEAD_EVENT_NAME || 'Waves - Qualified Lead' },
  { conversionType: 'completed_job_revenue', actionName: () => process.env.GOOGLE_ADS_DM_COMPLETED_JOB_EVENT_NAME || 'Waves - Completed Job Revenue' },
];
const META_EVENTS = [
  { conversionType: 'qualified_lead', eventName: 'Lead' },
  { conversionType: 'completed_job_revenue', eventName: 'Purchase' },
];

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const metaApiVersion = () => process.env.META_ADS_API_VERSION || process.env.META_CAPI_API_VERSION || 'v25.0';
const metaToken = () => (process.env.META_ADS_ACCESS_TOKEN || process.env.META_CAPI_ACCESS_TOKEN || '').trim() || null;
const metaPixelId = () => (process.env.META_CAPI_PIXEL_ID || '').trim() || null;

function compareCounts({ platform, label, wavesSent, platformRecorded }) {
  const sent = Number(wavesSent) || 0;
  const recorded = Number(platformRecorded) || 0;
  const ratio = sent > 0 ? Math.round((recorded / sent) * 100) / 100 : null;
  let status = 'ok';
  if (sent >= MIN_SENT_FOR_DROP && recorded === 0) status = 'missing';
  else if (sent >= MIN_SENT_FOR_DROP && recorded < sent * LOW_MATCH_RATIO) status = 'low';
  else if (recorded >= MIN_RECEIVED_FOR_OVERCOUNT && recorded > Math.max(sent, 1) * HIGH_MATCH_RATIO) status = 'high';
  return { platform, label, wavesSent: sent, platformRecorded: recorded, ratio, status };
}

function settledGoogleWindow(now) {
  const firstDay = etDateString(addETDays(now, -7));
  const lastDay = etDateString(addETDays(now, -2));
  const afterLastDay = etDateString(addETDays(now, -1));
  return { firstDay, lastDay, sinceTs: parseETDateTime(`${firstDay}T00:00`), untilTs: parseETDateTime(`${afterLastDay}T00:00`) };
}

function settledMetaWindow(now) {
  const firstDay = etDateString(addETDays(now, -7));
  const endDay = etDateString(now);
  const sinceTs = parseETDateTime(`${firstDay}T00:00`);
  const untilTs = parseETDateTime(`${endDay}T00:00`);
  return { firstDay, endDay, sinceTs, untilTs, startS: Math.floor(sinceTs.getTime() / 1000), endS: Math.floor(untilTs.getTime() / 1000) };
}

function aggregateGoogleSummaries(rows, firstDay, lastDay) {
  const totals = new Map();
  for (const row of rows || []) {
    const s = row.offline_conversion_upload_conversion_action_summary || row;
    const name = s?.conversion_action_name;
    if (!name || s.client === 2 || s.client === 'GOOGLE_ADS_API' || s.client === 3 || s.client === 'GOOGLE_ADS_WEB_CLIENT') continue;
    for (const day of s.daily_summaries || []) {
      const uploadDay = dateOnlyString(day.upload_date);
      if (uploadDay && uploadDay >= firstDay && uploadDay <= lastDay) {
        totals.set(name, (totals.get(name) || 0) + (Number(day.successful_count) || 0));
      }
    }
  }
  return totals;
}

const GOOGLE_LIVE_STATUSES = ['sent', 'pending', 'failed', 'partial_success'];
const META_LIVE_STATUSES = ['sent', 'failed'];

async function readGoogleMatch(now, customer) {
  if (!customer) return { configured: false, comparisons: [] };
  const win = settledGoogleWindow(now);
  // payload_summary.liveAttemptedAt records the live ingest timestamp across
  // validate->live promotions and failed retries without being overwritten by
  // reconcilePendingRequests (which updates sent_at/updated_at 24-48h later);
  // legacy rows fall back to created_at.
  const tsExpr = "COALESCE(NULLIF(payload_summary->>'liveAttemptedAt', '')::timestamptz, created_at)";
  const [sentRows, summaryRows] = await Promise.all([
    db('google_ads_conversion_uploads')
      .where('validate_only', false).whereIn('status', GOOGLE_LIVE_STATUSES)
      .whereRaw(`${tsExpr} >= ?`, [win.sinceTs]).whereRaw(`${tsExpr} < ?`, [win.untilTs])
      .groupBy('conversion_type').select('conversion_type', db.raw('count(*)::int AS n')),
    customer.query(`SELECT offline_conversion_upload_conversion_action_summary.conversion_action_name,
      offline_conversion_upload_conversion_action_summary.client, offline_conversion_upload_conversion_action_summary.daily_summaries
      FROM offline_conversion_upload_conversion_action_summary`),
  ]);
  const sentByType = new Map(sentRows.map((r) => [r.conversion_type, Number(r.n) || 0]));
  const acceptedByName = aggregateGoogleSummaries(summaryRows, win.firstDay, win.lastDay);
  const comparisons = GOOGLE_ACTION_CONFIG.map((cfg) => compareCounts({
    platform: 'google', label: cfg.actionName(),
    wavesSent: sentByType.get(cfg.conversionType) || 0,
    platformRecorded: acceptedByName.get(cfg.actionName()) || 0,
  }));
  return { configured: true, window: `${win.firstDay}..${win.lastDay}`, comparisons };
}

function accumulateMetaBuckets(counts, data, startS, endS) {
  for (const bucket of data) {
    const ts = Date.parse(String(bucket?.start_time || '').replace(/\+0000$/, 'Z')) / 1000;
    if (Number.isFinite(ts) && (ts < startS || ts >= endS)) continue;
    for (const item of bucket?.data || []) {
      if (item?.value) counts[item.value] = (counts[item.value] || 0) + (Number(item.count) || 0);
    }
  }
}

async function fetchMetaPixelStats({ pixelId, token, startS, endS, fetchImpl }) {
  const counts = {};
  let url = `${GRAPH}/${metaApiVersion()}/${pixelId}/stats?aggregation=event&start_time=${startS}&end_time=${endS}`;
  for (let page = 0; url && page < MAX_META_PAGES; page += 1) {
    const resp = await fetchImpl(url, { method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
    const json = await resp.json().catch(() => null);
    if (!resp.ok || !Array.isArray(json?.data)) {
      const code = json?.error?.code ? ` code ${json.error.code}` : '';
      throw new Error(`Meta stats HTTP ${resp.status}${code}: ${json?.error?.message || 'unexpected response'}`);
    }
    accumulateMetaBuckets(counts, json.data, startS, endS);
    const next = json?.paging?.next;
    url = next && String(next).startsWith(`${GRAPH}/`) ? next : null;
  }
  if (url) throw new Error(`Meta stats exceeded ${MAX_META_PAGES} pages`);
  return counts;
}

async function readMetaMatch(now, fetchImpl = global.fetch) {
  const pixelId = metaPixelId();
  const token = metaToken();
  if (!pixelId || !token) return { configured: false, comparisons: [], pageViews: null };
  const win = settledMetaWindow(now);
  const tsExpr = 'COALESCE(sent_at, updated_at, created_at)';
  const [sentRows, metaCounts] = await Promise.all([
    db('meta_conversion_uploads')
      .where('test_mode', false).whereIn('status', META_LIVE_STATUSES)
      .whereRaw(`${tsExpr} >= ?`, [win.sinceTs]).whereRaw(`${tsExpr} < ?`, [win.untilTs])
      .groupBy('event_name').select('event_name', db.raw('count(*)::int AS n')),
    fetchMetaPixelStats({ pixelId, token, startS: win.startS, endS: win.endS, fetchImpl }),
  ]);
  const sentByEvent = new Map(sentRows.map((r) => [r.event_name, Number(r.n) || 0]));
  const comparisons = META_EVENTS.map(({ eventName }) => compareCounts({
    platform: 'meta', label: eventName, wavesSent: sentByEvent.get(eventName) || 0, platformRecorded: metaCounts[eventName] || 0,
  }));
  return { configured: true, window: `${win.firstDay}..${win.endDay}`, pageViews: metaCounts.PageView || 0, comparisons };
}

function isUnknownSourceLead(row) {
  if (!row || !row.lead_source_id) return true;
  const type = String(row.source_type || '').trim().toLowerCase();
  const name = String(row.source_name || '').trim().toLowerCase();
  return UNKNOWN_NAMES.has(type) || UNKNOWN_NAMES.has(name);
}

async function readUnknownSourceShare(now) {
  const sinceTs = parseETDateTime(`${etDateString(addETDays(now, -14))}T00:00`);
  const rows = await scopeToProspects(
    db('leads as l')
      .leftJoin('lead_sources as ls', 'ls.id', 'l.lead_source_id')
      .whereNull('l.deleted_at').where('l.created_at', '>=', sinceTs)
      .whereRaw("LOWER(TRIM(COALESCE(l.status, ''))) <> 'disqualified'"),
    'l',
  ).select('l.id', 'l.customer_id', 'l.phone', 'l.email', 'l.first_name', 'l.last_name',
    'l.lead_source_id', 'ls.name as source_name', 'ls.source_type as source_type');
  const realLeads = rows.filter((r) => !isInternalTestContact({
    customerId: r.customer_id, phone: r.phone, email: r.email, firstName: r.first_name, lastName: r.last_name,
  }));
  const unknown = realLeads.filter(isUnknownSourceLead).length;
  const total = realLeads.length;
  const unknownPct = total > 0 ? Math.round((unknown / total) * 100) : 0;
  return {
    windowDays: 14, total, unknown, known: total - unknown, unknownPct,
    flagged: total >= MIN_LEADS_FOR_UNKNOWN_ALERT && unknownPct >= UNKNOWN_PCT_THRESHOLD,
  };
}

function evaluateAll({ google, meta, leads }) {
  const issues = [];
  for (const c of [...(google?.comparisons || []), ...(meta?.comparisons || [])]) {
    if (c.status === 'ok') continue;
    issues.push({
      key: `${c.platform}:${c.label}:${c.status}`,
      line: `- ${c.platform === 'google' ? 'Google' : 'Meta'} ${c.label} (${c.status}): Waves sent ${c.wavesSent}, platform recorded ${c.platformRecorded}`,
    });
  }
  if (meta?.configured && meta.pageViews === 0) issues.push({ key: 'meta:pageview-zero', line: '- Meta Pixel PageView count is 0 over the last 7 days' });
  if (leads?.flagged) issues.push({ key: 'leads:unknown-source-high', line: `- Unknown lead source share is ${leads.unknownPct}% (${leads.unknown} of ${leads.total} real leads in 14d)` });
  return issues;
}

function composeMatchDigest(issues) {
  const itemKeys = issues.map((i) => i.key).sort();
  const count = itemKeys.length;
  return {
    spec: {
      area: 'Leads', action: 'check ad conversion match and lead sources',
      why: cutAtWord(`Ad tracking or source matching flagged ${plural(count, 'gap')} in the daily audit.`, MAX_WHY_CHARS),
      severity: 'broken', link: LINK, subject: { type: 'check', id: DIGEST_KEY }, doneWhen: 'count_zero', who: 'claude',
    },
    text: ['Daily sent-vs-received ad match and lead-source check found gaps.', '', 'Findings:', ...issues.map((i) => i.line)].join('\n').slice(0, DETAIL_MAX_CHARS),
    itemKeys,
    count,
  };
}

async function preservedUncheckedIssues({ google, meta, leads }) {
  const uncheckedPrefixes = [];
  if (!google || !google.configured) uncheckedPrefixes.push('google:');
  if (!meta || !meta.configured) uncheckedPrefixes.push('meta:');
  if (!leads) uncheckedPrefixes.push('leads:');
  if (!uncheckedPrefixes.length) return { issues: [], knownPrior: true };
  try {
    const rows = await require('../admin-alert-episodes').openAdminAlertMetadata(db, DIGEST_KEY);
    const matching = rows.filter((m) => m?.opsKey === DIGEST_KEY || m?.dedupeKey === DIGEST_KEY);
    const knownPrior = matching.every((m) => Array.isArray(m.itemKeys));
    const kept = new Set();
    for (const metaRow of matching) {
      for (const k of metaRow.itemKeys || []) {
        if (uncheckedPrefixes.some((p) => k.startsWith(p))) kept.add(k);
      }
    }
    return {
      issues: [...kept].sort().map((k) => ({ key: k, line: `- ${k} (retained while reader unavailable)` })),
      knownPrior,
    };
  } catch (err) {
    logger.warn(`[ad-match-health] prior digest lookup failed: ${err.message}`);
    return { issues: [], knownPrior: false };
  }
}

const cleanCid = (v) => String(v || '').replace(/[^\d]/g, '');

function resolveDataManagerCustomer() {
  const dmCid = cleanCid(process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID || process.env.GOOGLE_ADS_CUSTOMER_ID);
  const dmLogin = cleanCid(process.env.GOOGLE_ADS_DATA_MANAGER_LOGIN_CUSTOMER_ID || process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID);
  if (!dmCid || (dmCid === cleanCid(process.env.GOOGLE_ADS_CUSTOMER_ID) && dmLogin === cleanCid(process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID))) {
    return getCustomer();
  }
  if (!hasCredentials()) return null;
  const { GoogleAdsApi } = require('google-ads-api');
  const api = new GoogleAdsApi({
    client_id: process.env.GOOGLE_ADS_CLIENT_ID, client_secret: process.env.GOOGLE_ADS_CLIENT_SECRET, developer_token: process.env.GOOGLE_ADS_DEVELOPER_TOKEN,
  });
  return api.Customer({ customer_id: dmCid, refresh_token: process.env.GOOGLE_ADS_REFRESH_TOKEN, ...(dmLogin ? { login_customer_id: dmLogin } : {}) });
}

async function runAdMatchHealth({ now = new Date(), customer = resolveDataManagerCustomer(), fetchImpl = global.fetch } = {}) {
  const failures = [];
  const guard = async (label, fn) => {
    try { return await fn(); } catch (err) {
      const msg = errorText(err);
      failures.push(`${label}: ${msg}`);
      logger.warn(`[ad-match-health] ${label} failed: ${msg}`);
      return null;
    }
  };
  const [google, meta, leads] = await Promise.all([
    guard('Google match read', () => readGoogleMatch(now, customer)),
    guard('Meta match read', () => readMetaMatch(now, fetchImpl)),
    guard('Unknown source read', () => readUnknownSourceShare(now)),
  ]);
  const evaluated = evaluateAll({ google, meta, leads });
  const retained = await preservedUncheckedIssues({ google, meta, leads });
  const seenKeys = new Set(evaluated.map((i) => i.key));
  const issues = [...evaluated, ...retained.issues.filter((i) => !seenKeys.has(i.key))];
  const snapshot = {
    checkedAt: now.toISOString(), google, meta, leads,
    issueCount: issues.length, issues: issues.map((i) => i.key), errors: failures,
  };
  await saveHealthSnapshot(SETTINGS_KEY, 'Latest daily sent-vs-received ad match and unknown-source lead check', snapshot);
  const digest = await syncEngineeringDigest({
    key: DIGEST_KEY, subject: 'FIX: ad conversion match or lead sources need a look',
    ...composeMatchDigest(issues), resolvedBy: 'ad-match-health:clean-run',
    preserveOnEmpty: failures.length > 0 || !retained.knownPrior,
  });
  logger.info(`[ad-match-health] issues=${issues.length} unknownPct=${leads?.unknownPct ?? 'n/a'}% errors=${failures.length}`);
  if (failures.length) throw new Error(`ad match health: ${failures.join('; ')}`);
  return { ...snapshot, digest };
}

module.exports = {
  runAdMatchHealth, DIGEST_KEY, SETTINGS_KEY,
  _private: {
    compareCounts, isUnknownSourceLead, aggregateGoogleSummaries, settledGoogleWindow, settledMetaWindow,
    resolveDataManagerCustomer, readGoogleMatch, readMetaMatch, readUnknownSourceShare, evaluateAll, composeMatchDigest,
  },
};
