'use strict';

/**
 * Morning paid-page health check (daily 6:30 AM ET).
 * Validates allowed domains + private-IP socket pin before every fetch,
 * checks HTTP 200, HTTPS, <=3 redirects with gclid intact, bounded body,
 * non-empty <title>, and required tracking tags. Ignores intentional noindex.
 */
const http = require('http');
const https = require('https');
const { enums } = require('google-ads-api');
const db = require('../../models/db');
const logger = require('../logger');
const { getCustomer } = require('./google-ads');
const { errorText } = require('./google-ads-config');
const { alertEpisodesLive } = require('../../config/feature-gates');
const { composeAdminAlert, raiseAdminAlert, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { hasNewItemKeys } = require('../ops-digest');
const { isBlockedHostname, rejectingLookup } = require('../seo/contact-finder')._internals;
const { saveHealthSnapshot, syncEngineeringDigest } = require('./health-check-helpers');
const { extractTitle, notFoundHeading, SOFT_404_RE } = require('../content/content-registry-live-status');

const ACTIVE_KEY = 'ads-health:paid-pages';
const PAUSED_KEY = 'ads-paid-pages-paused';
const SETTINGS_KEY = 'ads.paid_page_health.latest';
const LINK = '/admin/ppc';
const CONTROL_URL = 'https://www.google.com/generate_204';
const PROBE_GCLID = 'waves_health_probe';
const MAX_HOPS = 3;
const TIMEOUT_MS = 12000;
const RECHECK_DELAY_MS = 15000;
const MAX_BODY_BYTES = 1024 * 1024;
const CONCURRENCY = 4;
const DETAIL_MAX_CHARS = 2000;
const ALLOWED_HOSTS = new Set(['wavespestcontrol.com', 'www.wavespestcontrol.com', 'portal.wavespestcontrol.com']);
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const CORE_CHECKS = [
  ['https://www.wavespestcontrol.com/pest-control-lakewood-ranch-fl/', 'active', 'core'],
  ['https://www.wavespestcontrol.com/pest-control/', 'active', 'core'],
  ['https://wavespestcontrol.com/book/', 'active', 'core'],
  ['https://wavespestcontrol.com/pest-control', 'active', 'redirect'],
  ['http://wavespestcontrol.com/pest-control/', 'active', 'redirect'],
  ['https://www.wavespestcontrol.com/cockroach-control/', 'paused', 'core'],
  ['https://www.wavespestcontrol.com/estimate/bed-bug-treatment/', 'paused', 'core'],
  ['https://www.wavespestcontrol.com/lawn-care/', 'paused', 'core'],
].map(([url, tier, source]) => ({ url, tier, source }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const normalizeTargetUrl = (raw) => { const u = new URL(raw); u.hash = ''; return u.toString(); };
const withProbeGclid = (raw) => { const u = new URL(raw); if (!u.searchParams.get('gclid')) u.searchParams.set('gclid', PROBE_GCLID); return u.toString(); };
const isEnabledEnum = (val, enumTbl) => val === 'ENABLED' || (typeof val === 'number' && (enumTbl?.[val] === 'ENABLED' || val === 2));

function requiredMarkers() {
  const ga4 = (process.env.PAID_PAGE_GA4_ID || 'G-1RK611G6BK').trim();
  const aw = (process.env.PAID_PAGE_AW_ID || 'AW-16570435591').trim();
  const meta = (process.env.META_CAPI_PIXEL_ID || '1850861752369946').trim();
  return [
    ...(ga4 && ga4 !== 'none' ? [{ label: `GA4 (${ga4})`, needle: ga4 }] : []),
    ...(aw && aw !== 'none' ? [{ label: `Google Ads (${aw})`, needle: aw }] : []),
    ...(meta && meta !== 'none' ? [{ label: `Meta Pixel (${meta})`, needle: meta }] : []),
    { label: 'gtag', needle: 'gtag(' }, { label: 'fbq', needle: 'fbq(' }, { label: 'tel link', needle: 'tel:+1' },
  ];
}

function redactUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.username || u.password) { u.username = ''; u.password = ''; }
    return u.toString();
  } catch {
    return String(raw || '').trim().replace(/:\/\/[^/@\s]+@/, '://***@');
  }
}

function validateAllowedUrl(raw, base = undefined) {
  let u;
  try { u = new URL(raw, base); } catch { return { error: 'invalid URL' }; }
  if (!/^https?:$/.test(u.protocol)) return { error: `disallowed protocol: ${u.protocol}` };
  if (u.username || u.password) return { error: 'URL credentials not allowed' };
  const host = u.hostname.toLowerCase();
  if (isBlockedHostname(host) || !ALLOWED_HOSTS.has(host)) return { error: `disallowed host: ${host}` };
  return { url: u.toString(), parsed: u };
}

function adRowUrls(row, { groupStatus, urlList }) {
  const active = isEnabledEnum(row.campaign?.status, enums.CampaignStatus) && groupStatus;
  const out = [];
  for (const raw of urlList) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    let url = redactUrl(trimmed);
    try { const u = new URL(trimmed); if (!u.username && !u.password) url = normalizeTargetUrl(trimmed); } catch { /* keep redacted malformed URL */ }
    out.push({ url, rawHasCredentials: /:\/\/[^/@\s]+@/.test(trimmed), tier: active ? 'active' : 'paused', source: 'google_ads' });
  }
  return out;
}

function settleDiscovery(result, mapRow) {
  if (result.status === 'rejected') return { urls: [], error: errorText(result.reason) };
  return { urls: (result.value || []).flatMap(mapRow), error: null };
}

async function discoverAdUrls(customer) {
  if (!customer) return { urls: [], incomplete: true, fatal: false, error: 'Google Ads client not configured' };
  const [adRes, assetRes] = await Promise.allSettled([
    customer.query(`SELECT campaign.status, ad_group.status, ad_group_ad.status, ad_group_ad.ad.final_urls, ad_group_ad.ad.final_mobile_urls
      FROM ad_group_ad WHERE campaign.status != 'REMOVED' AND ad_group.status != 'REMOVED' AND ad_group_ad.status != 'REMOVED'`),
    customer.query(`SELECT campaign.status, asset_group.status, asset_group.final_urls, asset_group.final_mobile_urls
      FROM asset_group WHERE campaign.status != 'REMOVED' AND asset_group.status != 'REMOVED'`),
  ]);
  const adPart = settleDiscovery(adRes, (row) => adRowUrls(row, {
    groupStatus: isEnabledEnum(row.ad_group?.status, enums.AdGroupStatus) && isEnabledEnum(row.ad_group_ad?.status, enums.AdGroupAdStatus),
    urlList: [...(row.ad_group_ad?.ad?.final_urls || []), ...(row.ad_group_ad?.ad?.final_mobile_urls || [])],
  }));
  const assetPart = settleDiscovery(assetRes, (row) => adRowUrls(row, {
    groupStatus: isEnabledEnum(row.asset_group?.status, enums.AssetGroupStatus),
    urlList: [...(row.asset_group?.final_urls || []), ...(row.asset_group?.final_mobile_urls || [])],
  }));
  const errors = [adPart.error, assetPart.error].filter(Boolean);
  if (errors.length) logger.warn(`[paid-page-health] Google Ads discovery failed: ${errors.join('; ')}`);
  return { urls: [...adPart.urls, ...assetPart.urls], incomplete: errors.length > 0, fatal: errors.length > 0, error: errors.join('; ') || null };
}

function mergeTargets(discovered) {
  const byUrl = new Map();
  for (const entry of [...CORE_CHECKS, ...discovered]) {
    let key = redactUrl(entry.url);
    try { if (!entry.rawHasCredentials) key = normalizeTargetUrl(key); } catch { /* preserve redacted key */ }
    const cur = byUrl.get(key);
    if (!cur) byUrl.set(key, { id: key, url: key, rawHasCredentials: Boolean(entry.rawHasCredentials), tier: entry.tier, source: entry.source });
    else {
      if (entry.tier === 'active') cur.tier = 'active';
      if (entry.source === 'google_ads') cur.source = 'google_ads';
      if (entry.rawHasCredentials) cur.rawHasCredentials = true;
    }
  }
  return [...byUrl.values()];
}

function evaluateHtml(html, markers, finalUrl = null) {
  const issues = [];
  const title = extractTitle(html);
  if (!title) issues.push('missing page title');
  if (notFoundHeading(html) || SOFT_404_RE.test(title) || SOFT_404_RE.test(String(html || '').slice(0, 4000))) issues.push('soft 404 page');
  try {
    if (finalUrl && new URL(finalUrl).hostname.toLowerCase() === 'portal.wavespestcontrol.com') return issues;
  } catch { /* fall through to marker checks */ }
  for (const m of markers) if (!String(html || '').includes(m.needle)) issues.push(`missing ${m.label}`);
  return issues;
}

function safeNodeFetch(rawUrl, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(rawUrl);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, { method: 'GET', signal: opts?.signal, lookup: rejectingLookup, headers: { 'user-agent': 'WavesPaidPageHealth/1.0' } }, (res) => {
      const status = res.statusCode || 0;
      const headers = { get: (k) => res.headers[String(k).toLowerCase()] ?? null };
      if (status !== 200) { res.destroy(); return resolve({ status, ok: status >= 200 && status < 300, headers, text: async () => '' }); }
      const chunks = [];
      let bytes = 0;
      let tooLarge = false;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) { tooLarge = true; res.destroy(); return reject(new Error(`response body too large (>${MAX_BODY_BYTES} bytes)`)); }
        chunks.push(chunk);
      });
      res.on('end', () => { if (!tooLarge) resolve({ status, ok: true, headers, text: async () => Buffer.concat(chunks).toString('utf8') }); });
      res.on('error', reject);
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

async function readBoundedText(resp) {
  const len = Number(resp.headers?.get('content-length'));
  if (Number.isFinite(len) && len > MAX_BODY_BYTES) throw new Error(`response body too large (>${MAX_BODY_BYTES} bytes)`);
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (let bytes = 0; ;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) { await reader.cancel(); throw new Error(`response body too large (>${MAX_BODY_BYTES} bytes)`); }
      text += decoder.decode(value, { stream: true });
    }
  }
  const text = await resp.text();
  if (Buffer.byteLength(text || '', 'utf8') > MAX_BODY_BYTES) throw new Error(`response body too large (>${MAX_BODY_BYTES} bytes)`);
  return text;
}

const REQUEST_OPTS = () => ({ method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': 'WavesPaidPageHealth/1.0' } });

function nextRedirectUrl(currentUrl, location, expectedGclid) {
  if (!location) return { error: 'redirect missing Location header' };
  const checked = validateAllowedUrl(location, currentUrl);
  if (checked.error) return { error: `off-domain or invalid redirect (${checked.error})` };
  if (new URL(currentUrl).protocol === 'https:' && checked.parsed.protocol !== 'https:') return { error: 'redirect downgraded HTTPS to HTTP' };
  if (expectedGclid && checked.parsed.searchParams.get('gclid') !== expectedGclid) return { error: 'redirect stripped gclid' };
  return { url: checked.url };
}

async function checkUrl(target, { fetchImpl = safeNodeFetch, markers = requiredMarkers() } = {}) {
  const safeId = redactUrl(target.url);
  if (target.rawHasCredentials) return { ...target, id: safeId, url: safeId, status: null, hops: 0, finalUrl: safeId, networkError: false, issues: ['URL credentials not allowed'] };
  const initialCheck = validateAllowedUrl(target.url);
  if (initialCheck.error) return { ...target, id: safeId, url: safeId, status: null, hops: 0, finalUrl: safeId, networkError: false, issues: [initialCheck.error] };
  let currentUrl = withProbeGclid(initialCheck.url);
  const expectedGclid = new URL(currentUrl).searchParams.get('gclid');
  const visited = new Set([currentUrl]);
  let hops = 0;
  try {
    let resp = await fetchImpl(currentUrl, REQUEST_OPTS());
    while (REDIRECT_CODES.has(resp.status)) {
      if (hops >= MAX_HOPS) return { ...target, status: resp.status, hops, finalUrl: currentUrl, networkError: false, issues: [`too many redirects (>${MAX_HOPS})`] };
      const next = nextRedirectUrl(currentUrl, resp.headers?.get('location'), expectedGclid);
      if (next.error) return { ...target, status: resp.status, hops, finalUrl: currentUrl, networkError: false, issues: [next.error] };
      if (visited.has(next.url)) return { ...target, status: resp.status, hops, finalUrl: next.url, networkError: false, issues: ['redirect loop'] };
      visited.add(next.url);
      currentUrl = next.url;
      hops += 1;
      resp = await fetchImpl(currentUrl, REQUEST_OPTS());
    }
    const issues = [];
    if (new URL(currentUrl).protocol !== 'https:') issues.push('final URL is not HTTPS');
    if (resp.status !== 200) issues.push(`HTTP ${resp.status}`);
    else issues.push(...evaluateHtml(await readBoundedText(resp), markers, currentUrl));
    return { ...target, status: resp.status, hops, finalUrl: currentUrl, networkError: false, issues };
  } catch (err) {
    const reason = err?.name === 'TimeoutError' ? 'request timed out' : (err?.message || 'fetch failed');
    return { ...target, status: null, hops, finalUrl: currentUrl, networkError: !/body too large/i.test(reason), issues: [reason] };
  }
}

async function runPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let idx = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) { const pos = idx++; out[pos] = await fn(items[pos]); }
  }));
  return out;
}

async function verifyEgress(fetchImpl) {
  try {
    const resp = await fetchImpl(CONTROL_URL, { method: 'GET', signal: AbortSignal.timeout(8000) });
    if (resp.ok || resp.status === 204) return;
    throw new Error(`control returned HTTP ${resp.status}`);
  } catch (err) {
    throw new Error(`paid-page-health aborted (no network egress: ${err.message})`);
  }
}

async function preservedUncheckedKeys(conn, alertKey, checkedUrls, prefix) {
  if (!alertEpisodesLive()) return { keys: [], knownPrior: false };
  const rows = await require('../admin-alert-episodes').openAdminAlertMetadata(conn, alertKey);
  const matching = rows.filter((m) => m?.dedupeKey === alertKey || m?.opsKey === alertKey);
  if (!matching.length) return { keys: [], knownPrior: false };
  const knownPrior = matching.every((m) => Array.isArray(m.itemKeys) && (m.count == null || m.itemKeys.length >= m.count));
  const kept = new Set();
  for (const meta of matching) {
    for (const k of meta.itemKeys || []) {
      const stripped = k.startsWith(prefix) ? k.slice(prefix.length) : k;
      if (!checkedUrls.has(stripped)) kept.add(k);
    }
  }
  return { keys: [...kept].sort(), knownPrior };
}

const formatFailureLines = (failures) => failures.map((f) => `- ${f.url} (${f.status ?? 'error'}, ${f.hops} hops): ${f.issues.join(', ')}`);

function composeFailureCopy(failures, extraUncheckedKeys, { prefix, intro, uncheckedLabel, spec }) {
  const failedKeys = new Set(failures.map((f) => `${prefix}${f.id}`));
  const trulyUnchecked = extraUncheckedKeys.filter((k) => !failedKeys.has(k));
  const itemKeys = [...new Set([...failedKeys, ...trulyUnchecked])].sort();
  const confirmedCount = failures.length;
  const lines = [intro];
  if (confirmedCount) lines.push('', 'Failing pages:', ...formatFailureLines(failures));
  if (trulyUnchecked.length) lines.push('', uncheckedLabel, ...trulyUnchecked.map((k) => `- ${k.slice(prefix.length)}`));
  return { spec: spec(confirmedCount, trulyUnchecked.length), body: lines.join('\n').slice(0, DETAIL_MAX_CHARS), itemKeys, count: itemKeys.length };
}

function composeActiveAlert(failures, extraUncheckedKeys = []) {
  const out = composeFailureCopy(failures, extraUncheckedKeys, {
    prefix: 'page:', intro: 'Morning paid-page check confirmed a failure on two passes 15s apart. Fix before paid traffic hits a broken page.',
    uncheckedLabel: 'Unchecked destinations preserved from prior alert:',
    spec: (n, unchecked) => ({
      area: 'Leads',
      action: n === 0 ? 'check unchecked paid landing pages' : (n === 1 ? 'fix broken paid landing page' : `fix ${n} broken paid landing pages`),
      why: n === 0 ? `Discovery was incomplete so ${plural(unchecked, 'prior page')} could not be rechecked.`
        : (n === 1 ? 'One active paid landing page or redirect failed two morning checks.' : cutAtWord(`${plural(n, 'active paid landing page')} or redirects failed two morning checks.`, MAX_WHY_CHARS)),
      severity: 'needs-you', link: LINK, subject: { type: 'check', id: ACTIVE_KEY }, doneWhen: 'count_zero', who: 'person',
    }),
  });
  return { spec: out.spec, detail: out.body, itemKeys: out.itemKeys, count: out.count };
}

function composePausedDigest(failures, extraUncheckedKeys = []) {
  const out = composeFailureCopy(failures, extraUncheckedKeys, {
    prefix: 'paused-page:', intro: 'Paused-campaign landing pages failed two checks 15s apart. Fix before unpausing.',
    uncheckedLabel: 'Unchecked paused destinations preserved:',
    spec: (n, unchecked) => ({
      area: 'Leads',
      action: n === 0 ? 'check unchecked paused ad pages' : (n === 1 ? 'fix a paused ad landing page' : `fix ${n} paused ad landing pages`),
      why: n === 0 ? `Discovery was incomplete so ${plural(unchecked, 'paused ad page')} could not be rechecked.`
        : cutAtWord(`${plural(n, 'paused ad page')} failed the morning page or tag check.`, MAX_WHY_CHARS),
      severity: 'broken', link: LINK, subject: { type: 'check', id: PAUSED_KEY }, doneWhen: 'count_zero', who: 'claude',
    }),
  });
  return { spec: out.spec, text: out.body, itemKeys: out.itemKeys, count: out.count };
}

async function applyActiveAlert(failures, now, { incomplete = false, checkedUrls = new Set() } = {}) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${ACTIVE_KEY}`]);
    const prior = incomplete ? await preservedUncheckedKeys(trx, ACTIVE_KEY, checkedUrls, 'page:') : { keys: [], knownPrior: true };
    if (!failures.length && !prior.keys.length) {
      if (incomplete && !prior.knownPrior) return { count: 0, outcome: 'preserved_on_error' };
      const closed = alertEpisodesLive()
        ? Number(await require('../admin-alert-episodes').closeAdminAlertKeys(trx, [ACTIVE_KEY], 'count_zero', {
          now, resolution: 'Cleared: every active paid landing page and redirect passed',
        })) || 0 : 0;
      return { count: 0, outcome: closed ? 'closed' : 'clear' };
    }
    const composed = composeActiveAlert(failures, prior.keys);
    const opts = {
      dedupeKey: ACTIVE_KEY, trx, bell: true, refreshOnDedupe: true, bumpOnRefresh: true,
      ringOnRefresh: (_e, meta) => hasNewItemKeys(composed.itemKeys, meta?.itemKeys),
      detail: composed.detail, metadata: { itemKeys: composed.itemKeys, count: composed.count },
    };
    const res = alertEpisodesLive()
      ? await (() => {
        const a = composeAdminAlert(composed.spec);
        return require('../admin-alert-episodes').raiseAdminAlertWithReopen('system', a.headline, a.why, { ...opts, link: a.link, metadata: { ...opts.metadata, ...a.metadata } });
      })()
      : await raiseAdminAlert('system', composed.spec, opts);
    if (!res) throw new Error('active paid-page alert row was not written');
    return { count: composed.count, outcome: res.deduped ? 'refreshed' : 'raised' };
  });
}

async function runPaidPageHealth({
  now = new Date(), fetchImpl = safeNodeFetch, sleepImpl = sleep, customer = getCustomer(), recheckDelayMs = RECHECK_DELAY_MS,
} = {}) {
  const markers = requiredMarkers();
  const discovery = await discoverAdUrls(customer);
  const targets = mergeTargets(discovery.urls);
  const pass1 = await runPool(targets, CONCURRENCY, (t) => checkUrl(t, { fetchImpl, markers }));
  const attempted = pass1.filter((r) => r.status !== null || r.networkError);
  if (attempted.length && attempted.every((r) => r.networkError)) await verifyEgress(fetchImpl);
  const failing1 = pass1.filter((r) => r.issues.length > 0);
  const rechecked = new Map();
  if (failing1.length) {
    if (recheckDelayMs > 0) await sleepImpl(recheckDelayMs);
    for (const r of await runPool(failing1.map(({ id, url, rawHasCredentials, tier, source }) => ({ id, url, rawHasCredentials, tier, source })), CONCURRENCY, (t) => checkUrl(t, { fetchImpl, markers }))) {
      rechecked.set(r.url, r);
    }
  }
  const finalResults = pass1.map((r) => (r.issues.length ? rechecked.get(r.url) || r : r));
  const confirmed = finalResults.filter((r) => r.issues.length > 0);
  const activeFailures = confirmed.filter((r) => r.tier === 'active');
  const pausedFailures = confirmed.filter((r) => r.tier !== 'active');
  const snapshot = {
    checkedAt: now.toISOString(), total: finalResults.length, activeFailed: activeFailures.length, pausedFailed: pausedFailures.length,
    discoveryIncomplete: discovery.incomplete, googleDiscoveryError: discovery.error,
    results: finalResults.map(({ id, tier, source, status, hops, finalUrl, issues }) => ({ url: id, tier, source, status, hops, finalUrl, issues })),
  };
  await saveHealthSnapshot(SETTINGS_KEY, 'Latest morning paid-page and redirect health check', snapshot);
  const passedUrls = new Set(finalResults.filter((r) => !r.issues.length).map((r) => r.id));
  const activeAlert = await applyActiveAlert(activeFailures, now, { incomplete: discovery.incomplete, checkedUrls: passedUrls });
  const pausedPrior = discovery.incomplete ? await preservedUncheckedKeys(db, PAUSED_KEY, passedUrls, 'paused-page:') : { keys: [], knownPrior: true };
  const pausedDigest = await syncEngineeringDigest({
    key: PAUSED_KEY, subject: 'FIX: paused ad landing pages need a look', ...composePausedDigest(pausedFailures, pausedPrior.keys),
    resolvedBy: 'paid-page-health:clean-run', preserveOnEmpty: discovery.incomplete && !pausedPrior.knownPrior,
  });
  logger.info(`[paid-page-health] checked=${snapshot.total} activeFailed=${snapshot.activeFailed} pausedFailed=${snapshot.pausedFailed} incomplete=${discovery.incomplete}`);
  if (discovery.fatal) throw new Error(`paid-page-health Google discovery failed: ${discovery.error}`);
  return { ...snapshot, activeAlert, pausedDigest };
}

module.exports = {
  runPaidPageHealth, ACTIVE_KEY, PAUSED_KEY, SETTINGS_KEY,
  _private: { CORE_CHECKS, MAX_BODY_BYTES, validateAllowedUrl, requiredMarkers, discoverAdUrls, mergeTargets, evaluateHtml, checkUrl, composeActiveAlert, composePausedDigest },
};
