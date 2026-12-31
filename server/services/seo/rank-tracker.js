const db = require('../../models/db');
const logger = require('../logger');
const dataforseo = require('./dataforseo');
const { runExclusive } = require('../../utils/cron-lock');
const { isOwnedUrl } = require('./aeo-measurement');
const { WAVES_LOCATIONS } = require('../../config/locations');
const { etParts, etDateString, addETDays, dateOnlyString } = require('../../utils/datetime-et');

const TRACKED_COMPETITORS = ['turnerpest.com', 'hoskinspest.com', 'hometeampestdefense.com', 'orkin.com', 'terminix.com', 'trulynolen.com', 'nozzlenolen.com'];
const WAVES_PLACE_IDS = new Set(WAVES_LOCATIONS.map((l) => l.googlePlaceId).filter(Boolean));
const GOOGLE_HOST_RE = /^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const WAVES_TITLE_RE = /\bwaves\s+pest\s+control\b/i;

const HUB_CITIES = new Set(['bradenton', 'sarasota', 'lakewood-ranch', 'venice', 'parrish', 'north-port', 'port-charlotte', 'palmetto', 'englewood']);
const HUB_LAWN_CITIES = new Set(['bradenton', 'sarasota', 'lakewood-ranch', 'venice', 'parrish', 'north-port', 'port-charlotte']);
const HUB_TERMITE_CITIES = new Set(['bradenton', 'sarasota', 'lakewood-ranch', 'venice', 'parrish', 'port-charlotte']);
const HUB_RODENT_CITIES = new Set(['bradenton', 'sarasota', 'lakewood-ranch', 'venice', 'parrish', 'north-port', 'port-charlotte']);
const HUB_TS_CITIES = new Set(['bradenton', 'sarasota', 'lakewood-ranch', 'venice', 'parrish']);
const HUB_MOSQUITO_CITIES = new Set(['bradenton', 'palmetto', 'parrish']);

function hostFromUrl(value) {
  try {
    return new URL(String(value || '')).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function hostFromBreadcrumb(breadcrumb) {
  const base = String(breadcrumb || '').split('›')[0].trim();
  if (!base || /\s/.test(base)) return '';
  return hostFromUrl(/^https?:\/\//i.test(base) ? base : `https://${base}`);
}

function domainMatches(host, targetDomain) {
  const cleanHost = String(host || '').toLowerCase().replace(/^www\./, '');
  const cleanTarget = String(targetDomain || '').toLowerCase().replace(/^www\./, '');
  if (!cleanHost || !cleanTarget) return false;
  return cleanHost === cleanTarget || cleanHost.endsWith(`.${cleanTarget}`);
}

// Resolve the real website host for a DataForSEO SERP item, handling repaired
// google.<tld>/url?q=<target> redirects, /goto site_url normalization, and breadcrumbs.
function resolveItemHost(item) {
  if (!item || typeof item !== 'object') return '';
  const fromUrl = resultHost(item.url);
  if (fromUrl.includes('>')) {
    const target = fromUrl.split('>')[1].replace(/^www\./, '');
    if (target && !GOOGLE_HOST_RE.test(target)) return target;
  } else if (fromUrl && !GOOGLE_HOST_RE.test(fromUrl)) {
    return fromUrl.replace(/^www\./, '');
  }
  const fromSite = hostFromUrl(item.site_url);
  if (fromSite && !GOOGLE_HOST_RE.test(fromSite)) return fromSite;
  const rawDomain = String(item.domain || '').toLowerCase().replace(/^www\./, '');
  if (rawDomain && !GOOGLE_HOST_RE.test(rawDomain)) return rawDomain;
  const fromBreadcrumb = hostFromBreadcrumb(item.breadcrumb);
  if (fromBreadcrumb && !GOOGLE_HOST_RE.test(fromBreadcrumb)) return fromBreadcrumb;
  return '';
}

function isWavesMapEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.place_id && WAVES_PLACE_IDS.has(entry.place_id)) return true;
  if (domainMatches(resolveItemHost(entry), 'wavespestcontrol.com')) return true;
  return WAVES_TITLE_RE.test(String(entry.title || ''));
}

// Extract Waves' 1-based position inside a DataForSEO local_pack / maps block.
// Supports both wrapper containers (`local_pack` / `maps` with `.items[]`) and
// flat top-level `local_pack` business items.
function findMapPackPosition(items) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const entries = [];
  for (const item of list) {
    if (item.type !== 'local_pack' && item.type !== 'maps') continue;
    if (Array.isArray(item.items) && item.items.length > 0) {
      for (const child of item.items) {
        if (child && !child.is_paid) entries.push(child);
      }
    } else if (item.type === 'local_pack' && !item.is_paid) {
      entries.push(item);
    }
  }
  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx];
    if (!isWavesMapEntry(entry)) continue;
    return idx + 1;
  }
  return null;
}

function findAiOverview(items) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  return list.find((i) => i.type === 'ai_overview')
    || list.filter((i) => i.type === 'knowledge_graph')
      .flatMap((i) => (Array.isArray(i.items) ? i.items : []))
      .find((i) => i?.type === 'knowledge_graph_ai_overview_item')
    || list.find((i) => i.type === 'knowledge_graph_ai_overview_item')
    || null;
}

function pushAioSource(seen, sources, raw, cited) {
  if (!raw || typeof raw !== 'object') return;
  const url = typeof raw.url === 'string' ? raw.url : null;
  const host = resolveItemHost({ domain: raw.domain, url });
  if (!host && !url) return;
  const key = `${host}|${url || ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  const snippet = String(raw.text || raw.snippet || raw.description || raw.title || '').substring(0, 200);
  sources.push({ domain: host || raw.domain || '', url, snippet, cited });
}

function isWavesSource(source) {
  return domainMatches(source.domain, 'wavespestcontrol.com') || Boolean(source.url && isOwnedUrl(source.url));
}

function extractAiOverviewSources(aio) {
  if (!aio || typeof aio !== 'object') return { sources: [], wavesCited: false };
  const seen = new Set();
  const sources = [];
  const addAll = (arr, cited) => {
    if (!Array.isArray(arr)) return;
    for (const r of arr) pushAioSource(seen, sources, r, cited);
  };
  // Walk answer elements first so cited URLs are marked cited: true before
  // top-level aio.references (potential sources Google may have consulted).
  const walk = (nodes) => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      addAll(node.references, true);
      addAll(node.links, true);
      addAll(node.images, true);
      if (node.domain || node.url) pushAioSource(seen, sources, node, true);
      walk(node.items);
      walk(node.components);
    }
  };
  walk(aio.items);
  addAll(aio.references, false);
  // Match aio-pinned-capture.js / llm-mention-prober.js: only answer-element
  // citations prove Waves was cited; top-level references stay metadata only.
  const wavesCited = sources.some((s) => s.cited && isWavesSource(s));
  return { sources, wavesCited };
}

const KEYWORD_TARGET_RULES = [
  { re: /\bwdo\b|termite inspection/, cities: HUB_TERMITE_CITIES, cityPath: (c) => `/termite-control-${c}-fl/`, fallback: '/inspections/' },
  { re: /termite/, cities: HUB_TERMITE_CITIES, cityPath: (c) => `/termite-control-${c}-fl/`, fallback: '/termite-control/' },
  { re: /tree|shrub/, cities: HUB_TS_CITIES, cityPath: (c) => `/tree-and-shrub-care-${c}-fl/`, fallback: '/tree-and-shrub-care-bradenton-fl/' },
  { re: /lawn|weed|fertiliz/, cities: HUB_LAWN_CITIES, cityPath: (c) => `/lawn-care-${c}-fl/`, fallback: '/lawn-care-bradenton-fl/' },
  { re: /mosquito/, cities: HUB_MOSQUITO_CITIES, cityPath: (c) => `/mosquito-control-${c}-fl/`, fallback: '/mosquito-control-bradenton-fl/' },
  { re: /rodent|rat|mice|mouse/, cities: HUB_RODENT_CITIES, cityPath: (c) => `/rodent-control-${c}-fl/`, fallback: '/rodent-control/' },
  { re: /cockroach|roach/, cities: null, cityPath: null, fallback: '/cockroach-control/' },
];

// Map a tracked keyword row to its canonical hub money-page path when target_url is empty.
function resolveTargetUrlForKeyword(kw) {
  const keyword = String(kw?.keyword || '').toLowerCase();
  const rawCity = String(kw?.primary_city || '').trim().toLowerCase().replace(/\s+/g, '-');
  const city = HUB_CITIES.has(rawCity) ? rawCity : null;
  for (const rule of KEYWORD_TARGET_RULES) {
    if (!rule.re.test(keyword)) continue;
    return city && rule.cities && rule.cities.has(city) ? rule.cityPath(city) : rule.fallback;
  }
  return city ? `/pest-control-${city}-fl/` : '/pest-control-services/';
}

// What one result page held, stored with each rank row (serp_features.page). Counts and public result
// domains only. From 2026-11-06 no check found Waves or a tracked rival, also with DataForSEO's
// poisoned-page repair on (GATE_DATAFORSEO_RESOLVE_POISONED), and the row did not say why: a page with
// no organic results, with unrelated results, or with repaired ones. `repaired` counts organic results
// DataForSEO read again from the live web (their `checks` value names `from_web`).
// DataForSEO marks a repaired result with the entry `from_web` in its `checks` list. An object form counts
// only when it says true: `{ from_web: false }` is a result that was not repaired.
function repairedFromWeb(checks) {
  if (Array.isArray(checks)) return checks.includes('from_web');
  return Boolean(checks) && typeof checks === 'object' && checks.from_web === true;
}

// The site a result links to, read from its URL: the host, or the target of a Google redirect link
// (google.<tld>/url?q=<target> or ?url=<target>). From 2026-11-22 every repaired result carried the
// domain google.com, so `domain` alone cannot say which site the result is (Claude queue 5060dbe3).
function resultHost(url) {
  let parsed;
  try { parsed = new URL(String(url || '')); } catch { return ''; }
  const host = parsed.hostname.toLowerCase();
  if (/^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(host) && parsed.pathname === '/url') {
    const target = parsed.searchParams.get('q') || parsed.searchParams.get('url');
    if (target) {
      try { return `${host}>${new URL(target).hostname.toLowerCase()}`.slice(0, 80); } catch { /* not a URL */ }
    }
  }
  return host.slice(0, 80);
}

function pageFacts(items) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const types = {};
  for (const item of list) {
    const type = String(item.type || 'unknown').slice(0, 40);
    types[type] = (types[type] || 0) + 1;
  }
  const organic = list.filter(i => i.type === 'organic');
  return {
    items: list.length,
    types,
    organic: organic.length,
    repaired: organic.filter(i => repairedFromWeb(i.checks)).length,
    top_domains: organic.slice(0, 5).map(i => String(i.domain || '').toLowerCase().slice(0, 80)),
    top_hosts: organic.slice(0, 5).map(i => resultHost(i.url)),
  };
}

function extractSerpResultItems(serpData) {
  const items = serpData?.tasks?.[0]?.result?.[0]?.items;
  return Array.isArray(items) && items.length > 0 ? items : null;
}

function currentQueryKeySql(kwAlias = 'k') {
  return `lower(trim(COALESCE(${kwAlias}.keyword, ''))) || '|' || COALESCE(NULLIF(lower(trim(COALESCE(${kwAlias}.primary_city, ''))), ''), 'bradenton')`;
}

const CURRENT_QUERY_KEY_SQL = currentQueryKeySql('k');

function snapshotMatchesKeywordSql(alias, kwAlias = 'k') {
  return `(COALESCE(${alias}.serp_features->>'query_key', '') = '' OR ${alias}.serp_features->>'query_key' = ${currentQueryKeySql(kwAlias)})`;
}

function serpQueryKey(kw) {
  if (!kw) return '';
  const term = String(kw.keyword || '').trim().toLowerCase();
  const city = String(kw.primary_city || '').trim().toLowerCase() || 'bradenton';
  return `${term}|${city}`;
}

function parseSerpFeatures(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function snapshotMatchesKeyword(row, kw) {
  if (!row || !kw) return Boolean(row);
  const rowKey = parseSerpFeatures(row.serp_features)?.query_key;
  return !rowKey || rowKey === serpQueryKey(kw);
}

function parseSerpSnapshot(items, kw = null) {
  const wavesResult = items.find((i) => i.type === 'organic' && domainMatches(resolveItemHost(i), 'wavespestcontrol.com'));
  const competitorPositions = TRACKED_COMPETITORS.map((domain) => {
    const comp = items.find((i) => i.type === 'organic' && domainMatches(resolveItemHost(i), domain));
    return { domain, position: comp?.rank_absolute || null };
  }).filter((c) => c.position);

  const aio = findAiOverview(items);
  const queryKey = serpQueryKey(kw);
  const serpFeatures = {
    faq: items.some(i => i.type === 'faq'),
    paa: items.some(i => i.type === 'people_also_ask'),
    ai_overview: Boolean(aio),
    local_pack: items.some(i => i.type === 'maps' || i.type === 'local_pack'),
    video: items.some(i => i.type === 'video'),
    featured_snippet: items.some(i => i.type === 'featured_snippet'),
    page: pageFacts(items),
    ...(queryKey ? { query_key: queryKey } : {}),
  };
  const extracted = aio ? extractAiOverviewSources(aio) : { sources: [], wavesCited: false };
  return {
    organicPosition: wavesResult ? wavesResult.rank_absolute : null,
    mapPackPosition: findMapPackPosition(items),
    serpFeatures,
    competitorPositions,
    aiOverviewCited: extracted.wavesCited,
    aiOverviewSources: extracted.sources,
  };
}

async function loadDashboardHistory(kw, since, fetchSince, spanDays) {
  const rows = await db('seo_rank_history')
    .where('keyword_id', kw.id)
    .where('check_date', '>=', fetchSince)
    .orderBy('check_date', 'desc');
  const matching = rows.filter((r) => snapshotMatchesKeyword(r, kw));
  const latestDate = dateOnlyString(matching[0]?.check_date);
  if (!latestDate || latestDate < since) return [];
  const windowStart = etDateString(addETDays(new Date(`${latestDate}T12:00:00Z`), -spanDays));
  return matching.filter((r) => { const d = dateOnlyString(r.check_date); return d >= windowStart && d <= latestDate; });
}

// A stored row with no position and no SERP facts is a check that returned
// nothing (the provider was down or unpaid). It is not a ranking.
function isRankCheck(row, kw) {
  return row.organic_position != null || row.map_pack_position != null || hasPopulatedSerpRow(row, kw);
}

// Places gained between two checks (positive = improved). Null when either
// check has no position: a keyword that entered or left the page has no
// honest number.
function rankDelta(latest, baseline) {
  const curr = latest?.organic_position;
  const prev = baseline?.organic_position;
  return curr && prev ? prev - curr : null;
}

// What happened between the first and last check of the window. Each check
// reads the first results page only, so "no position" means "not on page one".
function rankMovement(latest, baseline) {
  if (!latest) return 'unchecked';
  const curr = latest.organic_position;
  if (!baseline) return curr ? 'single' : 'unranked';
  const prev = baseline.organic_position;
  if (curr && prev) return curr < prev ? 'improving' : (curr > prev ? 'declining' : 'stable');
  // Entering or leaving the page needs the one stored position to be on it: a
  // Search Console stand-in past the tenth place is neither.
  const placed = curr ? latest : baseline;
  if (!isOnPageOne({ currentPosition: placed.organic_position, serpFeatures: placed.serp_features })) return 'unranked';
  return curr ? 'new' : 'lost';
}

// What a keyword with no check in the window reports: no date, no positions.
const NO_CHECK = Object.freeze({ check_date: null });
const IMPROVED = new Set(['improving', 'new']);
const DECLINED = new Set(['declining', 'lost']);

// A results-page check reads page one only, so any position it stores is on
// it. The Search Console stand-in (no results page to read) stores an average
// position that can be far past it.
function isOnPageOne(row) {
  const position = row.currentPosition;
  if (!position) return false;
  return parseSerpFeatures(row.serpFeatures)?.fallback !== 'gsc' || position <= 10;
}

const inFlightKeywordClaims = new Map();
const dailyAlertSerial = new Map();

async function withKeywordSerpClaim(keywordId, date, work, queryKey = '') {
  const key = queryKey ? `${keywordId}:${date}:${queryKey}` : `${keywordId}:${date}`;
  while (inFlightKeywordClaims.has(key)) {
    const pending = inFlightKeywordClaims.get(key);
    let waited;
    try { waited = await pending; } catch (err) {
      if (inFlightKeywordClaims.get(key) === pending) inFlightKeywordClaims.delete(key);
      throw err;
    }
    if (waited?.claimed) return { claimed: false, waited: true, reason: 'in_flight' };
    if (inFlightKeywordClaims.get(key) === pending) inFlightKeywordClaims.delete(key);
  }
  const exec = (async () => {
    const lockRes = await runExclusive(`seo-serp:${key}`, async () => ({ claimed: true, value: await work() }), { recordHealth: false });
    return (!lockRes || lockRes.skipped) ? { claimed: false, waited: false, reason: lockRes?.reason || 'lease_held' } : lockRes;
  })();
  inFlightKeywordClaims.set(key, exec);
  try { return await exec; } finally {
    if (inFlightKeywordClaims.get(key) === exec) inFlightKeywordClaims.delete(key);
  }
}

// A row that holds a full results page, as opposed to the empty row a check
// leaves behind when the provider returned nothing.
function fullSerpRowSql(alias) {
  return `(${alias}.serp_features IS NOT NULL AND (${alias}.serp_features - 'query_key' - 'fallback') <> '{}'::jsonb AND COALESCE(${alias}.serp_features->>'fallback', '') <> 'gsc')`;
}

// Priority keywords that fell 3 or more places, or left page one (a full page
// with no position), since their last real check. Those that left come first.
// Leaving needs the earlier position to be on page one, by isOnPageOne's rule.
async function loadTodayPriorityDrops(today) {
  const result = await db.raw(
    `SELECT k.keyword, k.primary_city AS city, t.organic_position AS curr, p.organic_position AS prev, p.check_date AS prev_date
     FROM seo_target_keywords k
     JOIN seo_rank_history t ON t.keyword_id = k.id AND t.check_date = ?
     JOIN LATERAL (
       SELECT h.organic_position, h.check_date, h.serp_features FROM seo_rank_history h
       WHERE h.keyword_id = k.id AND h.check_date < ? AND ${snapshotMatchesKeywordSql('h')}
         AND (h.organic_position IS NOT NULL OR ${fullSerpRowSql('h')})
       ORDER BY h.check_date DESC LIMIT 1
     ) p ON true
     WHERE k.priority = 1 AND ${snapshotMatchesKeywordSql('t')}
       AND p.organic_position IS NOT NULL
       AND ((t.organic_position IS NOT NULL AND (t.organic_position - p.organic_position) >= 3)
         OR (t.organic_position IS NULL AND ${fullSerpRowSql('t')}
           AND (COALESCE(p.serp_features->>'fallback', '') <> 'gsc' OR p.organic_position <= 10)))
     ORDER BY (t.organic_position IS NULL) DESC, (t.organic_position - p.organic_position) DESC, k.keyword ASC`,
    [today, today],
  );
  return (result?.rows || []).map((r) => {
    const to = r.curr == null ? null : Number(r.curr);
    return {
      keyword: r.keyword, city: r.city, from: Number(r.prev), to,
      delta: to == null ? null : to - Number(r.prev), prevDate: dateOnlyString(r.prev_date),
    };
  });
}

function rankDropLine(a) {
  const since = a.prevDate ? `vs ${a.prevDate}` : '';
  if (a.to == null) return `"${a.keyword}" ${a.from}→off page one${since && ` (${since})`}`;
  return `"${a.keyword}" ${a.from}→${a.to} (↓${a.delta}${since && ` ${since}`})`;
}

const ALERT_LOCK_MAX_ATTEMPTS = 6;
const ALERT_LOCK_RETRY_DELAY_MS = 250;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function writeDailyRankDropAlert(today) {
  const drops = await loadTodayPriorityDrops(today);
  const dedupeKey = `owner-alert:seo-rank-drops:${today}`;
  if (!drops.length) {
    await require('../ops-digest').resolveOpsDigest({ key: 'owner-alert:seo-rank-drops', dedupeKey, source: null, resolvedBy: 'seo-rank-drops', lockKey: dedupeKey });
    return { drops: [], recorded: true };
  }
  const alertText = drops.slice(0, 3).map(rankDropLine).join('\n');
  const what = drops.some((a) => a.to == null) ? 'fell 3 or more places or left page one' : 'fell 3 or more places';
  const res = await require('../owner-alerts').recordOwnerAlert('seo-rank-drops', {
    action: 'check SEO rank drops',
    why: `${drops.length} priority keyword${drops.length === 1 ? '' : 's'} ${what} since the prior check.`,
    subject: { type: 'check', id: 'seo-rank-drops' },
    text: `SEO Rank Drops:\n${alertText}${drops.length > 3 ? `\n+${drops.length - 3} more` : ''}\n\nCheck: /admin/seo`,
    link: '/admin/seo',
    dedupeKey,
  });
  const recorded = Boolean(res?.ok === true && res?.channel === 'in_app');
  if (!recorded) logger.warn(`[rank-tracker] daily rank-drop alert write failed (${res?.error || res?.channel || 'no_row'}) for ${today}`);
  return { drops, recorded };
}

async function runDailyRankDropRefreshOnce(today, options) {
  const maxAttempts = options?.maxAttempts ?? ALERT_LOCK_MAX_ATTEMPTS;
  const retryDelayMs = options?.retryDelayMs ?? ALERT_LOCK_RETRY_DELAY_MS;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const lockRes = await runExclusive(`seo-rank-drops:${today}`, () => writeDailyRankDropAlert(today), { recordHealth: false });
    if (lockRes && !lockRes.skipped) return lockRes.recorded ? lockRes.drops : [];
    const reason = lockRes?.reason || 'unknown';
    if (reason === 'lease_held' && attempt < maxAttempts) {
      await sleep(retryDelayMs * attempt);
      continue;
    }
    logger.warn(`[rank-tracker] skipped daily rank-drop alert refresh (${reason}) for ${today}`);
    return [];
  }
  return [];
}

async function refreshDailyRankDropAlert(today, options = {}) {
  // Serialize same-process refreshes back-to-back so a later scan's rebuild
  // always runs AFTER an earlier scan finishes instead of racing refreshOnDedupe.
  const prev = dailyAlertSerial.get(today) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => runDailyRankDropRefreshOnce(today, options));
  dailyAlertSerial.set(today, next);
  try {
    return await next;
  } finally {
    if (dailyAlertSerial.get(today) === next) dailyAlertSerial.delete(today);
  }
}

const UNPOPULATED_SERP_ROW_SQL = "(seo_rank_history.serp_features IS NULL OR (seo_rank_history.serp_features - 'query_key' - 'fallback') = '{}'::jsonb OR COALESCE(seo_rank_history.serp_features->>'fallback', '') = 'gsc') AND COALESCE(seo_rank_history.ai_overview_cited, false) = false";
const FULL_SERP_EXCLUDED_SQL = "(EXCLUDED.serp_features - 'query_key' - 'fallback') <> '{}'::jsonb AND COALESCE(EXCLUDED.serp_features->>'fallback', '') <> 'gsc'";
const QUERY_MISMATCH_SQL = "(COALESCE(seo_rank_history.serp_features->>'query_key', '') <> '' AND COALESCE(EXCLUDED.serp_features->>'query_key', '') <> '' AND seo_rank_history.serp_features->>'query_key' <> EXCLUDED.serp_features->>'query_key')";
const REPLACE_FIELDS_SQL = `(${FULL_SERP_EXCLUDED_SQL} OR ${QUERY_MISMATCH_SQL})`;

function hasPopulatedSerpRow(row, kw = null) {
  if (!row || (kw && !snapshotMatchesKeyword(row, kw))) return false;
  const features = parseSerpFeatures(row.serp_features);
  if (features?.fallback === 'gsc') return false;
  if (row.ai_overview_cited === true) return true;
  return Boolean(features && Object.keys(features).some((k) => k !== 'query_key' && k !== 'fallback'));
}

async function upsertDailySerpSnapshot(keywordId, checkDate, snapshot, kw) {
  const features = snapshot.serpFeatures || {};
  const incomingQueryKey = features.query_key || '';
  const result = await db.raw(
    `INSERT INTO seo_rank_history (
       keyword_id, check_date, organic_position, map_pack_position,
       serp_features, ai_overview_cited, ai_overview_sources, competitor_positions
     )
     SELECT ?, ?, ?, ?, ?::jsonb, ?, ?::jsonb, ?::jsonb
     FROM seo_target_keywords k
     WHERE k.id = ? AND (? = '' OR ${CURRENT_QUERY_KEY_SQL} = ?)
     FOR SHARE
     ON CONFLICT (keyword_id, check_date) DO UPDATE SET
       organic_position = CASE WHEN ${REPLACE_FIELDS_SQL} THEN EXCLUDED.organic_position ELSE COALESCE(EXCLUDED.organic_position, seo_rank_history.organic_position) END,
       map_pack_position = CASE WHEN ${REPLACE_FIELDS_SQL} THEN EXCLUDED.map_pack_position ELSE COALESCE(EXCLUDED.map_pack_position, seo_rank_history.map_pack_position) END,
       serp_features = EXCLUDED.serp_features,
       ai_overview_cited = EXCLUDED.ai_overview_cited,
       ai_overview_sources = EXCLUDED.ai_overview_sources,
       competitor_positions = CASE WHEN ${REPLACE_FIELDS_SQL} THEN EXCLUDED.competitor_positions ELSE COALESCE(NULLIF(EXCLUDED.competitor_positions, '[]'::jsonb), seo_rank_history.competitor_positions) END,
       updated_at = NOW()
     WHERE ${UNPOPULATED_SERP_ROW_SQL}
        OR NOT EXISTS (SELECT 1 FROM seo_target_keywords k WHERE k.id = seo_rank_history.keyword_id AND ${snapshotMatchesKeywordSql('seo_rank_history')})
     RETURNING ai_overview_cited, organic_position, map_pack_position`,
    [
      keywordId, checkDate, snapshot.organicPosition ?? null, snapshot.mapPackPosition ?? null,
      JSON.stringify(features), Boolean(snapshot.aiOverviewCited),
      JSON.stringify(snapshot.aiOverviewSources), JSON.stringify(snapshot.competitorPositions),
      keywordId, incomingQueryKey, incomingQueryKey,
    ],
  );
  const [written] = result?.rows || [];
  const winner = written || await db('seo_rank_history').where({ keyword_id: keywordId, check_date: checkDate }).first();
  const row = written || (hasPopulatedSerpRow(winner, kw) ? winner : null);
  if (!row) return { wrote: false, matched: false, cited: false, organicPosition: null, mapPackPosition: null };
  return {
    wrote: Boolean(written), matched: true, cited: Boolean(row.ai_overview_cited),
    organicPosition: row.organic_position ?? null, mapPackPosition: row.map_pack_position ?? null,
  };
}

function reusableTodayResult(todayRow, kw = null) {
  if (!hasPopulatedSerpRow(todayRow, kw)) return null;
  return {
    reused: true, wrote: false, organicPosition: todayRow.organic_position ?? null,
    previousPosition: undefined, mapPackPosition: todayRow.map_pack_position ?? null, serpFeatures: todayRow.serp_features || {},
  };
}

// DataForSEO rejects Parrish by name, so its searches go by map point, with the radius serpPoint knows it accepts.
function serpLocationFor(kw) {
  if (kw.primary_city === 'Parrish') {
    return require('./aio-pinned-capture').serpPoint(require('./aio-gap-sweep').CITY_COORDS.Parrish).location_coordinate;
  }
  return `${kw.primary_city || 'Bradenton'},Florida,United States`;
}

// Most blank searches one run asks for a second time. Each is a paid lookup.
const MAX_BLANK_RETRIES = 25;

async function fetchKeywordSnapshot(kw) {
  if (dataforseo.configured) {
    const location = serpLocationFor(kw);
    const serpData = dataforseo.isPaymentRequired() ? null : await dataforseo.serpOrganic(kw.keyword, location);
    if (!serpData && dataforseo.isPaymentRequired()) return { skipped: 'payment_required' };
    const items = extractSerpResultItems(serpData);
    return items ? { snapshot: parseSerpSnapshot(items, kw) } : { skipped: 'no_result' };
  }
  try {
    const gsc = await db('gsc_queries').where('query', kw.keyword).orderBy('date', 'desc').first();
    if (!gsc) return { skipped: 'no_result' };
    const queryKey = serpQueryKey(kw);
    return {
      snapshot: {
        organicPosition: Math.round(parseFloat(gsc.position)), mapPackPosition: null,
        serpFeatures: queryKey ? { fallback: 'gsc', query_key: queryKey } : { fallback: 'gsc' },
        competitorPositions: [], aiOverviewCited: false, aiOverviewSources: [],
      },
    };
  } catch { return { skipped: 'no_result' }; }
}

class RankTracker {
  /**
   * Run daily rank check for priority-1 keywords (or all if weekly).
   */
  async trackRanks(priorityFilter = null) {
    // Read ET — server runs UTC; Sunday-scan fired one day early at 8 PM ET Sat.
    const now = new Date();
    const today = etDateString(now);
    const dayOfWeek = etParts(now).dayOfWeek;

    let query = db('seo_target_keywords');
    if (priorityFilter) {
      query = query.where('priority', priorityFilter);
    } else {
      // Daily: priority 1. Sunday: all.
      query = dayOfWeek === 0 ? query : query.where('priority', 1);
    }

    const keywords = await query;
    logger.info(`Rank tracker: checking ${keywords.length} keywords`);

    const first = await this.checkPass(keywords, today);
    // A search that came back blank is asked once more, after the rest.
    const again = await this.checkPass(first.stopped ? [] : first.blank.slice(0, MAX_BLANK_RETRIES), today);
    const tracked = first.tracked + again.tracked;

    // Always reconcile today's daily rank-drop alert from persisted snapshots
    // when keywords were processed (including all-reused retries after an alert failure).
    const alerts = keywords.length > 0 ? await refreshDailyRankDropAlert(today) : [];

    logger.info(`Rank tracker: ${tracked} checked, ${first.blank.length} blank at first, ${alerts.length} alerts`);
    return { tracked, alerts };
  }

  // One pass over the keywords: how many stored a result, which came back blank, and whether credit ran out.
  async checkPass(keywords, date) {
    const pass = { tracked: 0, blank: [], stopped: false };
    for (const kw of keywords) {
      try {
        const result = await this.checkKeyword(kw, date);
        if (result?.skipped === 'payment_required') {
          logger.warn('Rank tracker: stopping run — DataForSEO returned 402 Payment Required');
          pass.stopped = true;
          break;
        }
        if (result?.skipped === 'no_result') pass.blank.push(kw);
        if (result?.skipped || result?.wrote === false) continue;
        pass.tracked++;
      } catch (err) {
        logger.error(`Rank check failed for "${kw.keyword}": ${err.message}`);
      }
    }
    return pass;
  }

  async checkKeyword(kw, date) {
    // Fast path: reuse an already-populated same-day SERP snapshot without taking a claim.
    const existing = reusableTodayResult(await db('seo_rank_history').where({ keyword_id: kw.id, check_date: date }).first(), kw);
    if (existing) return existing;

    const claim = await withKeywordSerpClaim(kw.id, date, async () => {
      // Recheck inside the claim in case another scan just populated today's row.
      const rechecked = reusableTodayResult(await db('seo_rank_history').where({ keyword_id: kw.id, check_date: date }).first(), kw);
      if (rechecked) return rechecked;

      const prev = await db('seo_rank_history')
        .where('keyword_id', kw.id)
        .where('check_date', '<', date)
        .orderBy('check_date', 'desc')
        .first();
      const previousPosition = prev ? prev.organic_position : undefined;

      const fetched = await fetchKeywordSnapshot(kw);
      if (fetched.skipped) {
        return { skipped: fetched.skipped, organicPosition: null, previousPosition, mapPackPosition: null, serpFeatures: {} };
      }

      const persisted = await upsertDailySerpSnapshot(kw.id, date, fetched.snapshot, kw);
      return {
        wrote: persisted.wrote,
        organicPosition: persisted.organicPosition,
        previousPosition,
        mapPackPosition: persisted.mapPackPosition,
        serpFeatures: fetched.snapshot.serpFeatures,
      };
    }, serpQueryKey(kw));

    if (claim.claimed) return claim.value;
    if (claim.reason && claim.reason !== 'lease_held' && claim.reason !== 'in_flight') {
      throw new Error(`SERP claim unavailable (${claim.reason})`);
    }
    const afterWait = reusableTodayResult(await db('seo_rank_history').where({ keyword_id: kw.id, check_date: date }).first(), kw);
    if (afterWait) return afterWait;
    return { skipped: 'in_progress', wrote: false, organicPosition: null, previousPosition: undefined, mapPackPosition: null, serpFeatures: {} };
  }

  /**
   * Get rankings dashboard data.
   */
  async getDashboard(days = 7) {
    const requested = Number(days);
    const spanDays = Number.isFinite(requested) && requested > 0 ? requested : 7;
    const now = new Date();
    const since = etDateString(addETDays(now, -spanDays));
    const fetchSince = etDateString(addETDays(now, -(spanDays * 2)));

    const keywords = await db('seo_target_keywords').orderBy('priority').orderBy('keyword');

    const rankings = [];
    for (const kw of keywords) {
      const history = await loadDashboardHistory(kw, since, fetchSince, spanDays);
      const checks = history.filter((h) => isRankCheck(h, kw));
      const latest = checks[0] || NO_CHECK;
      const baseline = checks.length > 1 ? checks[checks.length - 1] : null;

      rankings.push({
        ...kw,
        target_url: kw.target_url || resolveTargetUrlForKeyword(kw),
        currentPosition: latest.organic_position,
        previousPosition: baseline?.organic_position ?? null,
        mapPackPosition: latest.map_pack_position,
        checkedOn: dateOnlyString(latest.check_date),
        delta: rankDelta(latest, baseline),
        movement: rankMovement(checks[0], baseline),
        serpFeatures: latest.serp_features,
        aiOverviewCited: latest.ai_overview_cited,
        competitorPositions: latest.competitor_positions,
        history: checks.map(h => ({ date: h.check_date, position: h.organic_position })),
      });
    }

    const count = (test) => rankings.filter(test).length;
    return {
      rankings,
      summary: {
        total: rankings.length,
        checked: count(r => r.checkedOn),
        onPageOne: count(isOnPageOne),
        improving: count(r => IMPROVED.has(r.movement)),
        declining: count(r => DECLINED.has(r.movement)),
        stable: count(r => r.movement === 'stable'),
        inMapPack: count(r => r.mapPackPosition),
      },
    };
  }
}

module.exports = new RankTracker();
module.exports._private = {
  extractSerpResultItems,
  hasPopulatedSerpRow,
  pageFacts,
  parseSerpSnapshot,
  refreshDailyRankDropAlert,
  serpQueryKey,
  snapshotMatchesKeyword,
  snapshotMatchesKeywordSql,
  upsertDailySerpSnapshot,
  withKeywordSerpClaim,
  resultHost,
  resolveItemHost,
  findMapPackPosition,
  findAiOverview,
  extractAiOverviewSources,
  resolveTargetUrlForKeyword,
};
