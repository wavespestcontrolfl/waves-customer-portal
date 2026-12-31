/**
 * DataForSEO REST API Client
 * Auth: Basic auth with login:password
 * Base URL: https://api.dataforseo.com/v3
 * Rate limiting: 2000 tasks/minute
 * Gated behind GATE_SEO_INTELLIGENCE
 */

const logger = require('../logger');

const BASE_URL = 'https://api.dataforseo.com/v3';
const REQUEST_TIMEOUT_MS = Number(process.env.DATAFORSEO_TIMEOUT_MS) || 60000;
const PAYMENT_REQUIRED_COOLDOWN_MS = 60 * 60 * 1000;

function normalizeIndexedUrl(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/$/, '');
}

function hasUrlBoundary(candidate, clean) {
  if (!candidate.startsWith(clean)) return false;
  const next = candidate.charAt(clean.length);
  return next === '/' || next === '?' || next === '#';
}

function normalizedHost(value) {
  const clean = normalizeIndexedUrl(value);
  if (!clean) return '';
  try {
    return new URL(`https://${clean}`).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

// A SERP location can be a named place (location_name) or a "lat,lng[,radius]"
// coordinate (location_coordinate). Some small markets (e.g. Parrish, FL) aren't
// in DataForSEO's named-location DB and 40501 on location_name, so callers can
// pass coordinates instead. DataForSEO documents the coordinate as
// latitude,longitude,radius — a bare 2-part value happens to work for organic
// but not the documented contract, so we append a default radius (km) when one
// isn't supplied.
const SERP_COORDINATE_RADIUS_KM = 20;
function serpLocation(location) {
  const s = String(location || '').trim();
  if (/^-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?,\s*\d+(\.\d+)?$/.test(s)) return { location_coordinate: s.replace(/\s+/g, '') };
  if (/^-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?$/.test(s)) return { location_coordinate: `${s.replace(/\s+/g, '')},${SERP_COORDINATE_RADIUS_KM}` };
  return { location_name: location };
}

// GATE_DATAFORSEO_RESOLVE_POISONED (owner 2026-11-19): since 2026-09-26 Google has served some automated
// searches "poisoned" pages: a normal-looking results page whose organic results are mostly unrelated
// sites. With resolve_poisoned_results DataForSEO checks page one against Google's Web view and swaps
// poisoned organic results for verified ones (each marked checks: ['from_web']); every other item
// (AI Overview, People also ask, paid, map pack) comes back as collected, and a failed check returns
// the original page. Paid: one more SERP page per task. Read at call time; `?.()` so a whole-module
// feature-gates mock reads off.
function resolvePoisonedParam() {
  return require('../../config/feature-gates').dataforseoResolvePoisonedLive?.() === true
    ? { resolve_poisoned_results: true }
    : {};
}

// Since ~2026-11-06 every organic item DataForSEO returns carries Google's redirect wrapper:
// domain 'google.com' and url 'https://google.com/goto?url=...'. The real site is only in the
// breadcrumb ("https://www.masseyservices.com", or "https://www.orkin.com › ... › Title" on
// desktop). Restore `domain` in place: the breadcrumb host as Google shows it (www kept), plus
// site_url = the breadcrumb base URL (path segments are truncated text, not real paths) and
// domain_from_breadcrumb = true. `url` keeps the wrapper (it still leads to the page). Items with no usable
// breadcrumb host (social posts: "5 comments") and non-goto items stay as they are.

function isGotoItem(item) {
  if (!item || item.type !== 'organic' || typeof item.url !== 'string') return false;
  try {
    const u = new URL(item.url);
    return /^(www\.)?google\.com$/i.test(u.hostname) && u.pathname === '/goto';
  } catch { return false; }
}

function breadcrumbSite(breadcrumb) {
  const base = String(breadcrumb || '').split('›')[0].trim();
  // A site address has no spaces; "5 comments" and other text do.
  if (!base || /\s/.test(base)) return null;
  let u;
  try { u = new URL(/^https?:\/\//i.test(base) ? base : `https://${base}`); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return null;
  return { host: u.hostname.toLowerCase(), url: u.origin };
}

function normalizeGotoOrganic(data) {
  const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
  for (const task of tasks) {
    for (const result of Array.isArray(task?.result) ? task.result : []) {
      for (const item of Array.isArray(result?.items) ? result.items : []) {
        if (!isGotoItem(item)) continue;
        const site = breadcrumbSite(item.breadcrumb);
        if (!site) continue;
        // Only the site name is restored. `url` keeps Google's /goto link: it
        // still leads to the real page, and a breadcrumb gives only the site's
        // base address, so callers that fetch or classify `url` keep today's
        // behavior. `site_url` carries that base address for callers that want it.
        item.domain = site.host;
        item.site_url = site.url;
        item.domain_from_breadcrumb = true;
      }
    }
  }
  return data;
}

function siteSearchVerdict(result, clean) {
  if (!result || !Array.isArray(result.items)) return 'unknown';
  const target = normalizeIndexedUrl(clean);
  const targetHost = normalizedHost(target);
  if (!target || !targetHost) return 'unknown';

  const organic = result.items.filter((i) => i && (i.type === 'organic' || i.type == null));
  if (organic.length === 0) return 'not_indexed';

  let sawTargetHost = false;
  for (const item of organic) {
    if (isGotoItem(item)) {
      const site = breadcrumbSite(item.breadcrumb);
      if (site && site.host.replace(/^www\./, '') === targetHost) return 'indexed';
      continue;
    }
    const u = normalizeIndexedUrl(item.url || '');
    if (u === target || hasUrlBoundary(u, target)) return 'indexed';
    if (u && normalizedHost(u) === targetHost) sawTargetHost = true;
  }

  return sawTargetHost ? 'not_indexed' : 'unknown';
}

class DataForSEO {
  constructor() {
    this.login = process.env.DATAFORSEO_LOGIN;
    this.password = process.env.DATAFORSEO_PASSWORD;
    this._paymentRequiredUntil = 0;
  }

  isPaymentRequired(now = Date.now()) {
    return now < this._paymentRequiredUntil;
  }

  markPaymentRequired(now = Date.now(), cooldownMs = PAYMENT_REQUIRED_COOLDOWN_MS) {
    const alreadyPaused = this.isPaymentRequired(now);
    this._paymentRequiredUntil = Math.max(this._paymentRequiredUntil, now + cooldownMs);
    if (!alreadyPaused) {
      const mins = Math.max(1, Math.round(cooldownMs / 60000));
      logger.warn(`[dataforseo] 402: Payment Required — pausing DataForSEO requests for ${mins}m`);
    }
  }

  clearPaymentRequired() {
    this._paymentRequiredUntil = 0;
  }

  get configured() {
    return !!(this.login && this.password);
  }

  get authHeader() {
    return 'Basic ' + Buffer.from(`${this.login}:${this.password}`).toString('base64');
  }

  _notifyPaymentRequired(onPaymentRequired) {
    if (typeof onPaymentRequired === 'function') onPaymentRequired();
  }

  _shouldStopRetry(signal) {
    return Boolean((signal && signal.aborted) || this.isPaymentRequired());
  }

  async _parseResponse(res, endpoint, onPaymentRequired) {
    if (res.status === 402) {
      this.markPaymentRequired();
      this._notifyPaymentRequired(onPaymentRequired);
      return null;
    }
    if (!res.ok) {
      logger.error(`[dataforseo] ${res.status}: ${res.statusText}`);
      return null;
    }
    const data = await res.json();
    if (data?.status_code === 40200 || data?.tasks?.[0]?.status_code === 40200) {
      this.markPaymentRequired();
      this._notifyPaymentRequired(onPaymentRequired);
      return null;
    }
    const cost = data?.tasks?.[0]?.result ? (data.tasks[0].cost || 0) : 0;
    if (cost > 0) logger.info(`[dataforseo] ${endpoint} cost: $${cost}`);
    return data;
  }

  // `signal` (optional): a caller's abort, combined with the per-request
  // timeout; an aborted call returns null at once and is never retried.
  // `onPaymentRequired` (optional): called only when THIS call was skipped
  // during 402 cooldown or rejected with 402/40200 (never on a network drop
  // that may still have been billed).
  async request(endpoint, body, retries = 3, opts = {}) {
    const { signal, onPaymentRequired } = opts;
    const { isEnabled } = require('../../config/feature-gates');
    if (!isEnabled('seoIntelligence')) {
      logger.info(`[GATE BLOCKED] DataForSEO: ${endpoint}`);
      return null;
    }
    if (!this.configured) {
      logger.warn('[dataforseo] DATAFORSEO_LOGIN/PASSWORD not set');
      return null;
    }
    if (this.isPaymentRequired()) {
      this._notifyPaymentRequired(onPaymentRequired);
      return null;
    }

    const reqInit = {
      headers: {
        'Authorization': this.authHeader,
        'Content-Type': 'application/json',
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : { method: 'GET' }), // no body: a read of what an earlier task found
    };
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const res = await fetch(`${BASE_URL}${endpoint}`, {
          ...reqInit,
          // a stalled call must never hold a caller's lease/connection open
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (res.status === 429) {
          const wait = Math.min(1000 * Math.pow(2, attempt), 10000);
          logger.warn(`[dataforseo] Rate limited, retrying in ${wait}ms`);
          await new Promise(r => setTimeout(r, wait));
          if (this.isPaymentRequired()) {
            this._notifyPaymentRequired(onPaymentRequired);
            return null;
          }
          continue;
        }
        return await this._parseResponse(res, endpoint, onPaymentRequired);
      } catch (err) {
        if (this._shouldStopRetry(signal)) return null;
        if (attempt === retries) {
          logger.error(`[dataforseo] Failed after ${retries} attempts: ${err.message}`);
          return null;
        }
        await new Promise(r => setTimeout(r, 1000 * attempt));
        if (this._shouldStopRetry(signal)) return null;
      }
    }
    return null;
  }

  // SERP — organic results. Caller-overridable device so the serp-profiler
  // can cache distinct mobile vs desktop snapshots; defaults to mobile to
  // preserve the prior call shape (serp-analyzer.js etc. pass 2 args).
  // `location` may be a place name OR a "lat,lng" coordinate (see serpLocation).
  // With GATE_DATAFORSEO_RESOLVE_POISONED on, the task also asks DataForSEO to repair a
  // poisoned page (resolvePoisonedParam above).
  async serpOrganic(keyword, location = 'Bradenton,Florida,United States', device = 'mobile', { signal = null } = {}) {
    const data = await this.request('/serp/google/organic/live/advanced', [{
      keyword,
      ...serpLocation(location),
      language_name: 'English',
      device,
      os: device === 'desktop' ? 'macos' : 'iOS',
      ...resolvePoisonedParam(),
    }], 3, { signal });
    return normalizeGotoOrganic(data);
  }

  // SERP — Map Pack. `extra` merges extra task params (e.g. { search_places:false }
  // for coordinate-exact geo-grid pins); existing 2-arg callers are unaffected.
  async serpMaps(keyword, location = 'Bradenton,Florida,United States', extra = {}) {
    return this.request('/serp/google/maps/live/advanced', [{
      keyword,
      ...serpLocation(location),
      language_name: 'English',
      ...extra,
    }]);
  }

  // Backlinks for domain. dofollowOnly defaults true to preserve every existing
  // caller (verifier, scanCompetitorGaps); the deep-harvest passes false so the
  // scorer can also see nofollow opportunities (plan §4.1 — the prior hard
  // filter made nofollow links invisible).
  async getBacklinks(target, limit = 1000, { dofollowOnly = true, offset = 0, searchAfterToken = null } = {}) {
    // order_by uses the COMMA format ('rank,desc'); the prior 'rank.desc' (dot)
    // is rejected by DataForSEO with 40501 Invalid Field and silently returned
    // null — which is why scanCompetitorGaps never populated seo_competitor_backlinks.
    // rank_scale: one_hundred so domain_from_rank is 0–100 (DR semantics) — the
    // default one_thousand would store inflated DR in seo_backlinks /
    // seo_competitor_backlinks once this (newly un-broken) call returns data.
    const task = { target, limit, order_by: ['rank,desc'], rank_scale: 'one_hundred' };
    // Paging: prefer the result's search_after_token (no ceiling); plain offset
    // is capped by DataForSEO at 20,000 and kept only for small explicit skips.
    if (searchAfterToken) task.search_after_token = searchAfterToken;
    else if (offset) task.offset = offset;
    if (dofollowOnly) task.filters = ['dofollow', '=', true];
    return this.request('/backlinks/backlinks/live', [task]);
  }

  // Every referring domain pointing at a target — one row per domain
  // (domain, rank, backlinks count, first/last seen). The cheap, correct
  // primitive for "every site that links to competitor X" (deep harvest).
  async getReferringDomains(target, { limit = 1000, offset = 0 } = {}) {
    // No order_by — the referring_domains endpoint rejects it (40501 Invalid
    // Field). Callers sort client-side; DataForSEO returns highest-rank first.
    // offset enables paging past the 1000/call cap (result carries total_count).
    // rank_scale: one_hundred so `rank` comes back 0–100 (DR semantics) — the
    // default one_thousand would saturate scoreProspect's 0–100 DR clamp and
    // store 1000-scale values as DR.
    return this.request('/backlinks/referring_domains/live', [{ target, limit, offset, rank_scale: 'one_hundred' }]);
  }

  // Bulk domain rank for up to 1000 targets in ONE call (credit discipline).
  // rank_scale: one_hundred so `rank` comes back 0–100 (DR semantics) — the
  // default is 0–1000 and would saturate seo_link_domains.domain_rating.
  // Items carry { target, rank } only — no referring_domains / traffic.
  async bulkRanks(targets) {
    if (!Array.isArray(targets) || targets.length === 0) return null;
    return this.request('/backlinks/bulk_ranks/live', [{ targets, rank_scale: 'one_hundred' }]);
  }

  // Bulk backlink spam score for up to 1000 targets in ONE call — feeds the
  // spam/PBN drop-filter before we spend LLM/contact budget on a domain.
  async bulkSpamScore(targets) {
    if (!Array.isArray(targets) || targets.length === 0) return null;
    return this.request('/backlinks/bulk_spam_score/live', [{ targets }]);
  }

  // Bulk referring-domain counts for up to 1000 targets in ONE call
  // (items: { target, referring_domains }).
  async bulkReferringDomains(targets) {
    if (!Array.isArray(targets) || targets.length === 0) return null;
    return this.request('/backlinks/bulk_referring_domains/live', [{ targets }]);
  }

  // Bulk organic traffic estimate for up to 1000 targets in ONE call
  // (items: { target, metrics: { organic: { etv, count } } }); US / en.
  async bulkTrafficEstimation(targets) {
    if (!Array.isArray(targets) || targets.length === 0) return null;
    return this.request('/dataforseo_labs/google/bulk_traffic_estimation/live', [{ targets, location_code: 2840, language_code: 'en' }]);
  }

  // Keyword search volume
  async searchVolume(keywords) {
    return this.request('/keywords_data/google_ads/search_volume/live', [{
      keywords,
      location_code: 1015116, // Sarasota-Bradenton-North Port DMA
      language_code: 'en',
    }]);
  }

  // On-page audit
  async onPageAudit(url) {
    return this.request('/on_page/instant_pages', [{
      url,
      enable_javascript: true,
    }]);
  }

  // DataForSEO Labs — every keyword a domain ranks for (top ~100) in
  // Google's US database, ordered by search volume. Labs data is
  // national-level: a domain "not ranking" here means outside the top
  // ~100, NOT that no page exists — callers must join against the live
  // sitemap before treating a keyword as a page gap. ~$0.01 base +
  // $0.0001/row per call. `filters` passes through to the Labs filter
  // grammar (e.g. [['keyword_data.keyword','like','%sarasota%']]).
  async rankedKeywords(target, { limit = 1000, filters = null } = {}) {
    const task = {
      target,
      location_code: 2840, // United States — Labs national database
      language_code: 'en',
      limit,
      // Organic only — the Labs default is ['organic','paid'], and a paid
      // row would read as fake organic evidence downstream (Codex P2,
      // PR #1645).
      item_types: ['organic'],
      order_by: ['keyword_data.keyword_info.search_volume,desc'],
    };
    if (filters) task.filters = filters;
    return this.request('/dataforseo_labs/google/ranked_keywords/live', [task]);
  }

  // DataForSEO Labs — domains whose organic keyword set overlaps the
  // target's the most (ordered by intersections). exclude_top_domains
  // drops Wikipedia-class giants; the count filter drops one-keyword
  // accidental overlaps.
  async competitorsDomain(target, { limit = 40, minSharedKeywords = 30 } = {}) {
    return this.request('/dataforseo_labs/google/competitors_domain/live', [{
      target,
      location_code: 2840,
      language_code: 'en',
      limit,
      exclude_top_domains: true,
      filters: [['metrics.organic.count', '>', minSharedKeywords]],
    }]);
  }

  // Is an (external) URL in Google's index? Uses a `site:` SERP lookup.
  // Returns { verdict: 'indexed' | 'not_indexed' | 'unknown', cost }.
  async checkIndexedDetailed(url) {
    try {
      const clean = normalizeIndexedUrl(url);
      if (!clean) return { verdict: 'unknown', cost: 0 };
      if (this.isPaymentRequired()) return { verdict: 'unknown', cost: 0, paymentRequired: true };
      const data = await this.request('/serp/google/organic/live/advanced', [{
        keyword: `site:${clean}`,
        location_name: 'Bradenton,Florida,United States',
        language_name: 'English',
        device: 'desktop',
        os: 'macos',
      }]);
      if (!data && this.isPaymentRequired()) {
        return { verdict: 'unknown', cost: 0, paymentRequired: true };
      }
      const task = data?.tasks?.[0];
      const cost = Number(task?.cost) || 0;
      const verdict = siteSearchVerdict(task?.result?.[0], clean);
      return { verdict, cost };
    } catch {
      return { verdict: 'unknown', cost: 0 };
    }
  }
}

module.exports = new DataForSEO();
module.exports.DataForSEO = DataForSEO;
module.exports.serpLocation = serpLocation;
module.exports.normalizeIndexedUrl = normalizeIndexedUrl;
module.exports.PAYMENT_REQUIRED_COOLDOWN_MS = PAYMENT_REQUIRED_COOLDOWN_MS;
module.exports._test = { hasUrlBoundary, normalizeIndexedUrl, normalizeGotoOrganic, siteSearchVerdict };
