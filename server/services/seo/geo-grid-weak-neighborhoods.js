/**
 * geo-grid-weak-neighborhoods.js — maps weak geo-grid map-pack pins to real
 * local neighborhoods for Google Business Profile posts (owner 2026-12-03).
 *
 * Reads the latest complete scan in `geo_grid_ranks` (no external API calls,
 * $0 spend), maps weak pins (not in pack or rank > 3) to verified neighborhoods
 * inside that office's footprint, and rotates 2 GBP posts per weak neighborhood
 * before advancing to the next weakest neighborhood.
 *
 * Fail-open everywhere: missing tables, empty scans, mocked DBs in unit tests,
 * or strong grids (#1–#3 everywhere) return null so callers fall back cleanly
 * to the office's normal city wording.
 */

const db = require('../../models/db');
const { resolveLocation } = require('../../config/locations');
const { addETDays } = require('../../utils/datetime-et');

const DEFAULT_KEYWORD = 'pest control';
const WEAK_RANK_THRESHOLD = 3; // rank 1–3 is in the 3-pack; null or >3 is weak
const MAX_MATCH_MILES = 5.0; // ignore far-edge unpopulated ranch/water pins
const DEFAULT_LOOKBACK_DAYS = 21;
const DEFAULT_POSTS_PER_NEIGHBORHOOD = 2;
const EARTH_RADIUS_MILES = 3958.8;

// Normalized primary cities that belong to each office's own geo-grid. A post
// explicitly targeting an outer town (e.g. North Port posted on the Venice
// profile, or Palmetto posted on Parrish) must keep that town on line 1 instead
// of swapping in a neighborhood near the office center.
const PRIMARY_OFFICE_CITIES = Object.freeze({
  bradenton: new Set(['bradenton', 'lakewood ranch']),
  parrish: new Set(['parrish']),
  sarasota: new Set(['sarasota']),
  venice: new Set(['venice']),
});

// Verified residential communities inside each office's 5×5 geo-grid footprint.
// Every name is strictly vetted NOT to contain any foreign city name from
// CITY_TO_LOCATION so city-grounding guards (mentionsOtherCity) never reject
// generated GBP drafts.
const OFFICE_NEIGHBORHOODS = Object.freeze({
  bradenton: Object.freeze([
    { name: 'Heritage Harbour', lat: 27.4795, lng: -82.4635 },
    { name: 'Waterlefe', lat: 27.4930, lng: -82.4350 },
    { name: 'GreyHawk Landing', lat: 27.4710, lng: -82.3880 },
    { name: 'Mill Creek', lat: 27.4740, lng: -82.4120 },
    { name: 'Star Farms', lat: 27.4750, lng: -82.3470 },
    { name: 'Lorraine Lakes', lat: 27.4420, lng: -82.3450 },
    { name: 'Esplanade at Azario', lat: 27.4460, lng: -82.3610 },
    { name: 'Country Club East', lat: 27.3920, lng: -82.3740 },
    { name: 'The Lake Club', lat: 27.3910, lng: -82.3920 },
    { name: 'Waterside', lat: 27.3580, lng: -82.4210 },
    { name: 'Tara', lat: 27.4410, lng: -82.4760 },
    { name: 'River Club', lat: 27.4170, lng: -82.4410 },
  ]),
  parrish: Object.freeze([
    { name: 'North River Ranch', lat: 27.6060, lng: -82.4260 },
    { name: 'Bella Lago', lat: 27.6190, lng: -82.4570 },
    { name: 'Crosswind Ranch', lat: 27.6050, lng: -82.3920 },
    { name: 'Del Tierra', lat: 27.5370, lng: -82.3850 },
    { name: 'Rye Wilderness', lat: 27.5260, lng: -82.3570 },
    { name: 'Copperstone', lat: 27.5580, lng: -82.4390 },
    { name: 'Silverleaf', lat: 27.5470, lng: -82.4630 },
    { name: 'River Wilderness', lat: 27.5190, lng: -82.4220 },
    { name: 'Twin Rivers', lat: 27.5140, lng: -82.3920 },
    { name: 'Harrison Ranch', lat: 27.5550, lng: -82.4770 },
  ]),
  sarasota: Object.freeze([
    { name: 'The Meadows', lat: 27.3670, lng: -82.4690 },
    { name: 'Bent Tree', lat: 27.2990, lng: -82.4330 },
    { name: 'Bee Ridge', lat: 27.2830, lng: -82.4610 },
    { name: 'Gator Creek', lat: 27.2880, lng: -82.3950 },
    { name: 'Skye Ranch', lat: 27.2740, lng: -82.3820 },
    { name: 'Misty Creek', lat: 27.2820, lng: -82.3690 },
    { name: 'Artistry', lat: 27.3490, lng: -82.3730 },
    { name: 'Celery Fields', lat: 27.3330, lng: -82.4260 },
    { name: 'Serenoa', lat: 27.2690, lng: -82.4040 },
    { name: 'Twin Lakes', lat: 27.2850, lng: -82.4310 },
    { name: 'Palmer Ranch', lat: 27.2320, lng: -82.4680 },
    { name: 'Kensington Park', lat: 27.3630, lng: -82.4900 },
  ]),
  venice: Object.freeze([
    { name: 'Venetian Golf & River Club', lat: 27.1310, lng: -82.3980 },
    { name: 'Pinebrook South', lat: 27.1140, lng: -82.4230 },
    { name: 'Capri Isles', lat: 27.1160, lng: -82.4110 },
    { name: 'Grand Palm', lat: 27.0810, lng: -82.3620 },
    { name: 'IslandWalk', lat: 27.0600, lng: -82.3530 },
    { name: 'Gran Paradiso', lat: 27.0510, lng: -82.3450 },
    { name: 'Wellen Park', lat: 27.0480, lng: -82.3280 },
    { name: 'Plantation Golf & Country Club', lat: 27.0490, lng: -82.3870 },
    { name: 'Pelican Pointe', lat: 27.0820, lng: -82.4080 },
    { name: 'Jacaranda West', lat: 27.0580, lng: -82.4020 },
  ]),
});

function normalizeOfficeId(officeOrCity) {
  const raw = String(officeOrCity || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'lakewood-ranch' || raw === 'lakewood ranch') return 'bradenton';
  if (OFFICE_NEIGHBORHOODS[raw]) return raw;
  const resolved = resolveLocation(raw);
  return resolved && OFFICE_NEIGHBORHOODS[resolved.id] ? resolved.id : null;
}

function isPrimaryOfficeCity(officeId, cityLabel) {
  const office = normalizeOfficeId(officeId);
  if (!office) return false;
  const city = String(cityLabel || '').trim().toLowerCase();
  if (!city) return true;
  return PRIMARY_OFFICE_CITIES[office].has(city);
}

function haversineMiles(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(a)));
}

function nearestNeighborhood(officeId, lat, lng, maxMiles = MAX_MATCH_MILES) {
  const catalog = OFFICE_NEIGHBORHOODS[officeId];
  if (!catalog || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  let best = null;
  let bestDist = Infinity;
  for (let i = 0; i < catalog.length; i++) {
    const d = haversineMiles(lat, lng, catalog[i].lat, catalog[i].lng);
    if (d <= maxMiles && d < bestDist) {
      bestDist = d;
      best = { index: i, ...catalog[i], distanceMiles: Number(d.toFixed(2)) };
    }
  }
  return best;
}

function isWeakPin(pin) {
  if (!pin) return false;
  if (pin.found_in_pack === false) return true;
  const rank = pin.map_pack_rank == null ? null : Number(pin.map_pack_rank);
  return rank === null || !Number.isFinite(rank) || rank > WEAK_RANK_THRESHOLD;
}

function pinSeverityScore(pin) {
  if (pin.found_in_pack === false || pin.map_pack_rank == null) return 25;
  const rank = Number(pin.map_pack_rank);
  return Number.isFinite(rank) ? rank : 25;
}

/**
 * Pure: map weak pins from a single scan onto verified office neighborhoods,
 * sorted weakest-first (most missed pins, highest total weakness score, worst
 * single rank, then stable catalog index).
 */
function rankWeakNeighborhoods(officeId, pins = [], { maxMiles = MAX_MATCH_MILES } = {}) {
  const office = normalizeOfficeId(officeId);
  if (!office || !Array.isArray(pins) || !pins.length) return [];

  const buckets = new Map();
  for (const pin of pins) {
    if (!isWeakPin(pin)) continue;
    const hit = nearestNeighborhood(office, Number(pin.latitude), Number(pin.longitude), maxMiles);
    if (!hit) continue;
    const entry = buckets.get(hit.name) || {
      name: hit.name,
      officeId: office,
      catalogIndex: hit.index,
      weakPins: 0,
      missedPins: 0,
      severitySum: 0,
      worstRank: 0,
    };
    entry.weakPins += 1;
    if (pin.found_in_pack === false || pin.map_pack_rank == null) entry.missedPins += 1;
    const sev = pinSeverityScore(pin);
    entry.severitySum += sev;
    if (sev > entry.worstRank) entry.worstRank = sev;
    buckets.set(hit.name, entry);
  }

  return Array.from(buckets.values()).sort((a, b) => (
    b.missedPins - a.missedPins
    || b.severitySum - a.severitySum
    || b.weakPins - a.weakPins
    || a.catalogIndex - b.catalogIndex
  ));
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMentionsNeighborhood(text, neighborhoodName) {
  const hay = String(text || '').toLowerCase();
  const needle = String(neighborhoodName || '').trim().toLowerCase();
  if (!hay || !needle) return false;
  const rx = new RegExp(`(^|[^a-z0-9])${escapeRegex(needle)}($|[^a-z0-9])`, 'i');
  return rx.test(hay);
}

/**
 * Pure: pick the weakest neighborhood that has fewer than `postsPerNeighborhood`
 * (default 2) recent GBP posts naming it. Once every weak neighborhood hits the
 * target count, cycle to the lowest-count weakest neighborhood.
 */
function selectWeakNeighborhoodFromHistory(ranked = [], recentTexts = [], { postsPerNeighborhood = DEFAULT_POSTS_PER_NEIGHBORHOOD } = {}) {
  if (!Array.isArray(ranked) || !ranked.length) return null;
  const texts = Array.isArray(recentTexts) ? recentTexts.filter(Boolean) : [];
  const scored = ranked.map((item) => ({
    ...item,
    recentPosts: texts.reduce((n, txt) => n + (textMentionsNeighborhood(txt, item.name) ? 1 : 0), 0),
  }));
  const underTarget = scored.find((item) => item.recentPosts < postsPerNeighborhood);
  if (underTarget) return underTarget;
  return [...scored].sort((a, b) => (
    a.recentPosts - b.recentPosts
    || b.missedPins - a.missedPins
    || b.severitySum - a.severitySum
    || a.catalogIndex - b.catalogIndex
  ))[0];
}

function extractGbpTextsForOffice(rows, officeId) {
  const texts = [];
  const contentKey = `gbp_${officeId}`;
  for (const row of rows || []) {
    const posted = typeof row.platforms_posted === 'string'
      ? safeJsonParse(row.platforms_posted, [])
      : (Array.isArray(row.platforms_posted) ? row.platforms_posted : []);
    const pub = typeof row.published_content === 'string'
      ? safeJsonParse(row.published_content, null)
      : row.published_content;

    if (posted.length > 0) {
      const gbpEntries = posted.filter((p) => p && p.platform === 'gbp' && p.location === officeId);
      const succeeded = gbpEntries.some((p) => p.success === true);
      if (!succeeded) continue;

      const entryText = gbpEntries.find((p) => p.success === true && typeof p.content === 'string' && p.content.trim())?.content;
      if (entryText) {
        texts.push(entryText);
      } else if (pub && typeof pub[contentKey] === 'string' && pub[contentKey].trim()) {
        texts.push(pub[contentKey]);
      } else if (row.source_type === 'content_engine' && typeof row.description === 'string' && row.description.trim()) {
        texts.push(row.description);
      }
      continue;
    }

    if (pub && typeof pub[contentKey] === 'string' && pub[contentKey].trim()) {
      texts.push(pub[contentKey]);
    }
  }
  return texts;
}

function safeJsonParse(raw, fallback) {
  try { return JSON.parse(raw); } catch { return fallback; }
}

function canQueryKnex(knex) {
  if (!knex || typeof knex !== 'function') return false;
  // In unit tests without DATABASE_URL or a mocked db module, avoid opening a
  // real socket connection to localhost:5432 on default `db`.
  if (knex === db && process.env.NODE_ENV === 'test' && !process.env.DATABASE_URL && typeof knex.mock !== 'object') {
    return false;
  }
  return true;
}

async function fetchLatestCompletePins(knex, officeId, keyword) {
  const kw = String(keyword || DEFAULT_KEYWORD).trim().toLowerCase();
  const findRun = async (filterKeyword) => {
    let q = knex('geo_grid_ranks')
      .where({ office_id: officeId })
      .groupBy('scan_run_id', 'keyword')
      .havingRaw('count(*) >= (max(grid_size) * max(grid_size))')
      .orderBy('scan_run_id', 'desc')
      .select('scan_run_id', 'keyword');
    if (filterKeyword) q = q.whereRaw('lower(keyword) = ?', [filterKeyword]);
    return q.first();
  };

  const latest = (await findRun(kw)) || (await findRun(null));
  if (!latest) return [];
  return knex('geo_grid_ranks')
    .where({ office_id: officeId, scan_run_id: latest.scan_run_id, keyword: latest.keyword })
    .select('pin_row', 'pin_col', 'latitude', 'longitude', 'map_pack_rank', 'found_in_pack', 'scan_date');
}

async function fetchRecentGbpPostTexts(knex, officeId, { lookbackDays = DEFAULT_LOOKBACK_DAYS, now = new Date() } = {}) {
  const since = addETDays(now, -lookbackDays);
  const rows = await knex('social_media_posts')
    .where({ status: 'published' })
    .where('published_at', '>=', since)
    .orderBy('published_at', 'desc')
    .limit(150)
    .select('published_content', 'platforms_posted', 'source_type', 'description');
  return extractGbpTextsForOffice(rows, officeId);
}

/**
 * Fail-open DB reader: returns `{ name, officeId, weakPins, missedPins, recentPosts }`
 * for the weakest geo-grid neighborhood needing a GBP post, or null if no scan
 * exists, the office already ranks #1–#3 across the grid, or the DB is unavailable.
 */
async function pickWeakNeighborhood(officeOrCity, {
  cityLabel,
  keyword = DEFAULT_KEYWORD,
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
  postsPerNeighborhood = DEFAULT_POSTS_PER_NEIGHBORHOOD,
  now = new Date(),
  knex = db,
} = {}) {
  try {
    const officeId = normalizeOfficeId(officeOrCity);
    if (!officeId) return null;
    if (cityLabel && !isPrimaryOfficeCity(officeId, cityLabel)) return null;
    if (!canQueryKnex(knex)) return null;

    const pins = await fetchLatestCompletePins(knex, officeId, keyword);
    const ranked = rankWeakNeighborhoods(officeId, pins);
    if (!ranked.length) return null;

    let recentTexts = [];
    try {
      recentTexts = await fetchRecentGbpPostTexts(knex, officeId, { lookbackDays, now });
    } catch {
      recentTexts = [];
    }
    return selectWeakNeighborhoodFromHistory(ranked, recentTexts, { postsPerNeighborhood });
  } catch {
    return null;
  }
}

module.exports = {
  OFFICE_NEIGHBORHOODS,
  PRIMARY_OFFICE_CITIES,
  DEFAULT_POSTS_PER_NEIGHBORHOOD,
  normalizeOfficeId,
  isPrimaryOfficeCity,
  haversineMiles,
  nearestNeighborhood,
  rankWeakNeighborhoods,
  textMentionsNeighborhood,
  selectWeakNeighborhoodFromHistory,
  extractGbpTextsForOffice,
  pickWeakNeighborhood,
};
