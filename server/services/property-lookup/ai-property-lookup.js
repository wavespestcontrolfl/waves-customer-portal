/**
 * AI-powered property lookup helpers.
 *
 * The previous Apify-based scraper ran but got blocked by Zillow's anti-bot.
 * This module replaces it with a Claude call that uses the web_search tool to
 * pull stories from Zillow / Realtor / county records and synthesize a
 * confidence-rated answer.
 *
 * Individual providers are gated on their own API keys.
 * Fails closed — on any error, low-confidence answer, or unparseable response
 * we return null and the orchestrator falls back to stories=1 plus the UI
 * "verify stories" nudge.
 *
 * Tunables:
 *   AI_STORIES_TIMEOUT_MS  — request timeout (default 30000)
 *   AI_STORIES_MAX_SEARCHES — web_search tool max_uses (default 5)
 *
 * All logs are prefixed `[ai-stories]` so they're greppable in Railway.
 */

const logger = require('../logger');
const { readCountyConstruction } = require('../pricing-engine/structural-facts');
const MODELS = require('../../config/models');
const { anthropicMaxTokens } = require('../llm/anthropic-wire');
const { ledgerCall, ledgerCallRejected } = require('../llm-dispatch-metrics');
const { ledgerFetchJson } = require('../llm/ledger-fetch');
const { lookupParcelByPoint, parcelGisTimeoutMs } = require('./parcel-gis');
const { condoUnitFolioLive, lookupBusinessIdentityLive, commercialSuiteSizingLive } = require('../../config/feature-gates');
const { lookupCountyParcelByPoint, unitParcelFromAggregate, unitParcelFromAggregateRow, normalizeUnitId, lookupCountyParcelAttributesById, queryStreetSitusAddresses, countyUseDescToPropertyType, dorMajorCategory, normalizeCountyName } = require('./county-parcel-gis');
const { routeSpellingVariants, terminalSuffixVariant } = require('./route-spellings');
const { USPS_STREET_SUFFIXES, STREET_SUFFIX_CANON_OVERRIDES } = require('./usps-street-suffixes');

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_SEARCHES = 5;
const DEFAULT_COUNTY_TIMEOUT_MS = 8000;
const OPENAI_RESPONSES_API = 'https://api.openai.com/v1/responses';
const OPENAI_PROPERTY_MODEL = process.env.OPENAI_PROPERTY_MODEL || process.env.OPENAI_MODEL || 'gpt-6.1-terra';
const GEMINI_PROPERTY_MODEL = process.env.GEMINI_PROPERTY_MODEL || MODELS.GEMINI_VISION_BEST;
const MANATEE_PAO_BASE = 'https://www.manateepao.gov';
const MANATEE_PAO_SEARCH_URL = `${MANATEE_PAO_BASE}/wp-content/themes/frontier-child/models/pao-model-parcel-search-results.php`;
const MANATEE_PAO_LAND_URL = `${MANATEE_PAO_BASE}/wp-content/themes/frontier-child/models/pao-model-land.php`;
const MANATEE_PAO_BUILDINGS_URL = `${MANATEE_PAO_BASE}/wp-content/themes/frontier-child/models/pao-model-buildings.php`;
// Extra features / out-buildings (XFOB) model — pools, screen cages, spas,
// decks. Same model family as land/buildings (live-probed 2026-06-12; other
// guessed names 404 to the WP homepage, this one returns JSON).
const MANATEE_PAO_FEATURES_URL = `${MANATEE_PAO_BASE}/wp-content/themes/frontier-child/models/pao-model-features.php`;
// sc-pa.com now 301s to this host (seen 2026-11-02). A 301 turns the search POST into a GET of the landing page,
// so the address search must start on the new host.
const SARASOTA_PAO_BASE = 'https://www.sarasotapropertyappraiser.gov';
const SARASOTA_PAO_SEARCH_URL = `${SARASOTA_PAO_BASE}/propertysearch/Result`;
const SARASOTA_PAO_DETAIL_URL = `${SARASOTA_PAO_BASE}/propertysearch/parcel/details`;
const CHARLOTTE_PAO_BASE = 'https://www.ccappraiser.com';
// Switched 2026-12-04 from agis3 CCGISLayers (MapServer/0, /27) to Charlotte's
// live CCGIS_Web_Layers2022 service on agis (MapServer/1, /17).
const CHARLOTTE_GIS_ADDRESS_URL = 'https://agis.charlottecountyfl.gov/arcgis/rest/services/Essentials/CCGIS_Web_Layers2022/MapServer/1/query';
const CHARLOTTE_GIS_OWNERSHIP_URL = 'https://agis.charlottecountyfl.gov/arcgis/rest/services/Essentials/CCGIS_Web_Layers2022/MapServer/17/query';
const CHARLOTTE_PAO_RECORD_URL = `${CHARLOTTE_PAO_BASE}/Show_Parcel.asp`;
// Hillsborough (HCPA) — the property-search SPA's own JSON backend (no auth,
// live-probed 2026-08-05). BasicSearch resolves an address (or folio) to the
// pin ParcelData keys on; ParcelData returns the full CAMA record (buildings,
// land lines, construction info, extra features).
const HILLSBOROUGH_PAO_BASE = 'https://gis.hcpafl.org';
const HILLSBOROUGH_PAO_SEARCH_URL = `${HILLSBOROUGH_PAO_BASE}/CommonServices/property/search/BasicSearch`;
const HILLSBOROUGH_PAO_PARCEL_URL = `${HILLSBOROUGH_PAO_BASE}/CommonServices/property/search/ParcelData`;
const COUNTY_LOOKUP_MIN_REMAINING_MS = 750;
const MANATEE_CITY_NAMES = new Set([
  'ANNA MARIA',
  'BAYSHORE GARDENS',
  'BRADENTON',
  'BRADENTON BEACH',
  'CEDAR HAMMOCK',
  'CORTEZ',
  'DUETTE',
  'ELLENTON',
  'GILLETTE',
  'HOLMES BEACH',
  'LAKEWOOD RANCH',
  'LONGBOAT KEY',
  'MEMPHIS',
  'MYAKKA CITY',
  'ONECO',
  'PALMETTO',
  'PARRISH',
  'RUBONIA',
  'SAMOSET',
  'SOUTH BRADENTON',
  'TALLEVAST',
  'TERRA CEIA',
  'UNIVERSITY PARK',
  'WEST BRADENTON',
  'WEST SAMOSET',
  'WHITFIELD',
]);
const SARASOTA_CITY_NAMES = new Set([
  'BEE RIDGE',
  'ENGLEWOOD',
  'FRUITVILLE',
  'GULF GATE ESTATES',
  'LAKE SARASOTA',
  'LAUREL',
  'LONGBOAT KEY',
  'NOKOMIS',
  'NORTH PORT',
  'OSPREY',
  'PALMER RANCH',
  'SARASOTA',
  'SIESTA KEY',
  'SOUTHGATE',
  'SOUTH GATE RIDGE',
  'THE MEADOWS',
  'VENICE',
]);
const CHARLOTTE_CITY_NAMES = new Set([
  'BABCOCK RANCH',
  'BOCA GRANDE',
  'CHARLOTTE HARBOR',
  'CLEVELAND',
  'EL JOBEAN',
  'ENGLEWOOD',
  'GROVE CITY',
  'MANASOTA KEY',
  'MURDOCK',
  'PLACIDA',
  'PORT CHARLOTTE',
  'PUNTA GORDA',
  'ROTONDA',
  'ROTONDA WEST',
  'SOUTH GULF COVE',
]);
// South-Hillsborough corridor only (the reachable service area north of the
// Manatee line). The raw-address gate mirrors HILLSBOROUGH_ZIPS below; a
// confident geocode (geoOpensCountyGate) opens the county for ANY Hillsborough
// address, so a Brandon/Tampa lead still resolves through geo.
const HILLSBOROUGH_CITY_NAMES = new Set([
  'APOLLO BEACH',
  'BALM',
  'GIBSONTON',
  'LITHIA',
  'RIVERVIEW',
  'RUSKIN',
  'SUN CITY',
  'SUN CITY CENTER',
  'WIMAUMA',
]);
const COUNTY_ADDRESS_CITY_HINTS = new Set([
  ...MANATEE_CITY_NAMES,
  ...SARASOTA_CITY_NAMES,
  ...CHARLOTTE_CITY_NAMES,
  ...HILLSBOROUGH_CITY_NAMES,
]);
// Service-area county ZIP sets: single source in config/county-zips.js
// (SERVICE_AREA_COUNTY_ZIPS — shared with the watering-restriction resolver).
const { SERVICE_AREA_COUNTY_ZIPS } = require('../../config/county-zips');
const MANATEE_ZIPS = new Set(SERVICE_AREA_COUNTY_ZIPS.Manatee);
const MANATEE_SHARED_ZIPS = new Set(['34202', '34228', '34240', '34243']);
const SARASOTA_ZIPS = new Set(SERVICE_AREA_COUNTY_ZIPS.Sarasota);
const SARASOTA_SHARED_ZIPS = new Set(['34223', '34224', '34228', '34229', '34240', '34243', '34275']);
const CHARLOTTE_ZIPS = new Set(SERVICE_AREA_COUNTY_ZIPS.Charlotte);
const CHARLOTTE_SHARED_ZIPS = new Set(['33921', '33946', '33947', '33955', '34223', '34224']);
// South-Hillsborough ZIPs (Gibsonton, Lithia, Riverview, Ruskin, Apollo
// Beach, Sun City Center, Wimauma/Balm). None overlap the other county sets.
const HILLSBOROUGH_ZIPS = new Set([
  '33534', '33547', '33569', '33570', '33571', '33572', '33573', '33575',
  '33578', '33579', '33598',
]);
const DIRECT_PROPERTY_RECORD_PROVIDERS = new Set(['manatee_pao', 'sarasota_pao', 'charlotte_pao', 'hillsborough_pao']);
const AI_PROPERTY_PROVIDERS = new Set(['ai', 'claude', 'openai', 'gemini']);
const PROPERTY_EVIDENCE_FIELDS = [
  'propertyType', 'squareFootage', 'lotSize', 'yearBuilt', 'bedrooms', 'bathrooms',
  'stories', 'constructionMaterial', 'foundationType', 'roofType',
  // Total units on the record's parcel/building — evidence provenance is
  // what separates a REAL count from shapeAsPropertyRecord's truthy-1 seed
  // (trustedUnitCount / countyAttestedSmallResidential key on it).
  'unitCount',
  // Tri-state: true/false only when a county extra-features table was actually
  // parsed (pools are assessed improvements, so absence on a parsed roll is
  // meaningful); null = no signal, and isMissingPropertyValue(null) keeps
  // null records out of the evidence entirely.
  'hasPool',
];

const SOURCE_TYPE_WEIGHTS = {
  // Tech field-verified values (lookup-cache overrides) — a person who stood
  // on the property beats every remote source, including the live PAO.
  verified: 110,
  county: 100,
  // FDOR statewide cadastral roll — county-grade data, but an annual vintage:
  // sits above permits and below the live PAO so a fresh county record always
  // out-ranks it field-by-field.
  cadastral: 97,
  permit: 95,
  builder: 85,
  listing: 75,
  aggregator: 55,
  generic: 25,
  unknown: 20,
  model_inference: 10,
};

const SOURCE_TYPE_LABELS = {
  verified: 'tech verified',
  county: 'county record',
  cadastral: 'county cadastral roll (FDOR)',
  permit: 'permit record',
  builder: 'builder/floorplan',
  listing: 'listing',
  aggregator: 'aggregator',
  generic: 'generic web source',
  unknown: 'unknown source',
  model_inference: 'AI-reported record — needs confirmation',
};

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// Canonical address for AI search prompts. Google's formatted address fixes
// typos and postal-city mismatches the typed string carries (LWR / University
// Park addresses geocode to their real county city). Partial-match geocodes
// are low-trust — the geocoder guessed — so the typed address stays
// authoritative there. Trailing country noise is stripped for search prompts.
function canonicalLookupAddress(address, geoContext = null) {
  if (!geoContext?.formattedAddress || geoContext.partialMatch) return address;
  const cleaned = geoContext.formattedAddress.replace(/,?\s*(?:USA|United States)\s*$/i, '').trim();
  if (situsHouseNumberMismatch(address, cleaned)) return address;
  return cleaned || address;
}

// Positive-only geo gate: a confident geocode that places the address in a
// county (canonical county name or ZIP) opens that county's PAO gate even
// when the raw typed string fails the ZIP/city heuristics below. Geo never
// CLOSES a gate — on partial matches or geocode misses the raw-address logic
// still decides, so a geocode outage degrades to exactly today's behavior.
// County names only count inside Florida (Charlotte County, VA must not open
// the FL Charlotte PAO). The ZIP branch is inherently FL-bounded — the sets
// hold exact SWFL ZIPs — but a geocode that confidently places the address
// out of state is contradictory evidence and opens nothing.
function geoOpensCountyGate(geoContext, countyName, zipSet) {
  if (!geoContext || geoContext.partialMatch) return false;
  if (geoContext.state && geoContext.state !== 'FL') return false;
  if (geoContext.state === 'FL'
      && typeof geoContext.county === 'string'
      && geoContext.county.trim().toUpperCase() === countyName) return true;
  const zip = typeof geoContext.zip === 'string' ? geoContext.zip.trim().slice(0, 5) : null;
  return Boolean(zip && zipSet.has(zip));
}

// Legacy integer form — prefer lookupStoriesEvidenceFromAI, which keeps the
// provenance (confidence/source/basis) the bare integer discards.
async function lookupStoriesFromAI(address, hints = {}, options = {}) {
  const evidence = await lookupStoriesEvidenceFromAI(address, hints, options);
  return evidence?.value ?? null;
}

async function lookupStoriesEvidenceFromAI(address, hints = {}, options = {}) {
  if (!process.env.ANTHROPIC_API_KEY) {
    logger.info('[ai-stories] skipped — ANTHROPIC_API_KEY not set');
    return null;
  }
  if (!address || typeof address !== 'string' || address.trim().length < 5) {
    logger.warn('[ai-stories] skipped — address missing or too short');
    return null;
  }

  const configuredTimeoutMs = positiveInt(process.env.AI_STORIES_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const timeoutMs = positiveInt(options.timeoutMs, configuredTimeoutMs);
  const maxSearches = positiveInt(options.maxSearches || process.env.AI_STORIES_MAX_SEARCHES, DEFAULT_MAX_SEARCHES);

  const t0 = Date.now();
  logger.info('[ai-stories] calling Claude with web_search', {
    hints: Object.keys(hints).filter((k) => hints[k] != null),
    model: MODELS.WORKHORSE,
    timeoutMs,
    maxSearches,
  });

  try {
    // Lazy-require so module load doesn't depend on the SDK in test contexts.
    const Anthropic = require('@anthropic-ai/sdk');
    // maxRetries: 0 — a retry re-runs the full web_search budget; avoid the
    // default 2x-3x cost/latency multiplier on transient errors (degrades to null).
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });

    const resp = await ledgerCall('anthropic', MODELS.WORKHORSE, () => client.messages.create({
      model: MODELS.WORKHORSE,
      max_tokens: anthropicMaxTokens(MODELS.WORKHORSE, 1024),
      tools: [{
        type: 'web_search_20250305',
        name: 'web_search',
        max_uses: maxSearches,
      }],
      messages: [{
        role: 'user',
        content: buildPrompt(address, hints),
      }],
    }, { timeout: timeoutMs }), { laneId: 'property_trio' });

    const elapsedMs = Date.now() - t0;

    // Pull the final text block. Claude may emit tool_use blocks before its
    // text answer; we want the last text-type block in the content array.
    const textBlock = (resp.content || []).filter((b) => b.type === 'text').pop();
    if (!textBlock?.text) {
      ledgerCallRejected(resp, 'empty_text');
      logger.warn('[ai-stories] no text block in response', {
        elapsedMs,
        blockTypes: (resp.content || []).map((b) => b.type),
      });
      return null;
    }

    const parsed = parseStoriesJSON(textBlock.text);
    if (!parsed) {
      ledgerCallRejected(resp, 'invalid_json');
      logger.warn('[ai-stories] could not parse JSON', {
        elapsedMs,
        textLength: textBlock.text.length,
      });
      return null;
    }

    if (parsed.stories == null) {
      logger.info('[ai-stories] no answer found by AI', {
        elapsedMs,
        confidence: parsed.confidence,
        source: parsed.source,
      });
      return null;
    }

    // Accept any confidence level — the previous "discard low-confidence"
    // policy meant new-construction homes (no public listing yet) all came
    // back null and got the wrong default of 1. Better to accept Claude's
    // best inference and let the estimator eyeball it than to silently
    // under-price every brand-new 2-story. The provenance rides along so a
    // low-confidence inference can flag itself downstream instead of
    // masquerading as a looked-up fact.
    logger.info('[ai-stories] got stories', {
      stories: parsed.stories,
      confidence: parsed.confidence,
      source: parsed.source,
      basis: parsed.basis,
      elapsedMs,
    });
    return {
      value: parsed.stories,
      confidence: parsed.confidence || null,
      sourceUrl: parsed.source || null,
      sourceType: classifyPropertySource(parsed.source).type,
      basis: parsed.basis || null,
    };
  } catch (err) {
    logger.warn('[ai-stories] errored', {
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(err),
    });
    return null;
  }
}

function buildPrompt(address, hints = {}) {
  const hintLines = [];
  if (hints.subdivision) hintLines.push(`Subdivision: ${hints.subdivision}`);
  if (hints.squareFootage) hintLines.push(`Living area: ${hints.squareFootage} sf`);
  if (hints.bedrooms) hintLines.push(`Bedrooms: ${hints.bedrooms}`);
  if (hints.bathrooms) hintLines.push(`Bathrooms: ${hints.bathrooms}`);
  if (hints.yearBuilt) hintLines.push(`Year built: ${hints.yearBuilt}`);
  if (hints.propertyType) hintLines.push(`Type: ${hints.propertyType}`);
  const hintsBlock = hintLines.length
    ? `\nKnown property facts (use these to triangulate):\n${hintLines.map((l) => `- ${l}`).join('\n')}\n`
    : '';

  return `How many stories (floors above grade) does the residential property at this address have?

Address: ${address}
${hintsBlock}
Search aggressively across these source families. Use web_search multiple times if needed:

1. PRIMARY listing sites — start here, in this order: zillow.com, redfin.com, homes.com, realtor.com, trulia.com. Most listings show stories explicitly in the Facts & Features / Home Highlights section.
2. Secondary aggregators — compass.com, era.com, liveinswflorida.com, villageshomefinder.com, bradentonhomelocator.com. Try these when the primary sites don't surface the address (common for new construction or recently sold).
3. County property appraisers — manateepao.gov (Manatee), sc-pa.com (Sarasota), ccappraiser.com (Charlotte), hcpafl.org (Hillsborough). Authoritative for tax records; often include "stories" or "number of stories" fields.
4. Builder floorplan catalogs (when subdivision identifies a builder) — drhorton.com, pulte.com, lennar.com, mihomes.com, taylormorrison.com, mattamyhomes.com, neal-communities.com, kbhome.com, davidweekleyhomes.com, meritagehomes.com, ryanhomes.com, richmond-american.com, homesbywestbay.com. Match the home's square footage to a floorplan in the catalog.
5. Permit / contractor data — buildzoom.com sometimes has stories from building permits.

Inference rules when direct data is unavailable:
- Garage square footage is NOT counted as a story.
- A finished attic CAN count if a source lists it as a story.
- Ground-floor + second-floor = 2 stories. Single-floor ranch = 1 story.
- A 4+ bedroom new-construction SWFL home above ~2,500 sf is more often 2-story than 1-story.
- A "3.5 bath" or "2.5 bath" split is a strong 2-story signal (powder room downstairs).
- If the subdivision matches a known builder (e.g., "Bella Lago" → D.R. Horton), check that builder's floorplan catalog and match by square footage.

Respond with ONLY a JSON object — no preamble, no explanation, no markdown fences:
{"stories": <integer 1-4 or null>, "source": "<URL of primary source>", "confidence": "high" | "medium" | "low", "basis": "direct" | "builder_model" | "inferred"}

- "high" = two independent sources agree on the same number, OR one authoritative source (county records, builder floorplan match) is unambiguous.
- "medium" = a single listing or floorplan-by-sqft match.
- "low" = inference from bedroom/bath/sqft profile only.
- "basis": "direct" when a source states the story count for THIS address; "builder_model" when matched via a builder floorplan; "inferred" when derived from the bedroom/bath/sqft profile.

Make your best determination. Only return {"stories": null, ...} if you have absolutely no evidence — even an inference is more useful to the operator than null.`;
}

function parseStoriesJSON(text) {
  // Strip code fences if Claude wrapped the JSON despite being asked not to.
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  // Pull the first balanced { ... } block — Claude sometimes prefixes a sentence.
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    const n = parsed.stories;
    if (n != null) {
      if (!Number.isFinite(n) || n <= 0 || n > 10) return null;
      parsed.stories = Math.round(n);
    }
    return parsed;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────
// FULL PROPERTY LOOKUP
// ─────────────────────────────────────────────
// Pulls every public fact the pricing engine cares about (sqft, lot, year
// built, beds, baths, stories, property type, construction material).
// Returns the same normalized property-record shape used by the estimator.
async function lookupPropertyFromManateePAO(address, options = {}) {
  if (!address || typeof address !== 'string' || address.trim().length < 5) return null;
  if (!shouldQueryManateePAO(address, options.geoContext)) return null;

  const timeoutMs = positiveInt(options.timeoutMs || process.env.COUNTY_PROPERTY_TIMEOUT_MS, DEFAULT_COUNTY_TIMEOUT_MS);
  const t0 = Date.now();

  try {
    const search = await searchManateeParcel(address, timeoutMs, t0);
    if (!search?.parcelId) return null;
    return await fetchManateeParcelDetails(search, address, timeoutMs, t0);
  } catch (err) {
    logger.warn('[county-property] Manatee PAO errored', {
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(err),
    });
    return null;
  }
}

// Detail half of the Manatee lookup: takes a search match ({ parcelId,
// situsAddress, city }) from either the PAO address search or a GIS parcel
// match and turns it into a shaped county record.
async function fetchManateeParcelDetails(search, address, timeoutMs, t0 = Date.now(), opts = {}) {
  const remainingMs = remainingCountyLookupMs(t0, timeoutMs);
  if (remainingMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;

  const [land, buildings, features, parcelAttrs] = await Promise.all([
    fetchManateePaoJson(`${MANATEE_PAO_LAND_URL}?parid=${encodeURIComponent(search.parcelId)}`, remainingMs),
    fetchManateePaoJson(`${MANATEE_PAO_BUILDINGS_URL}?parid=${encodeURIComponent(search.parcelId)}`, remainingMs),
    // Pool/cage/spa evidence only — a features failure must never sink the
    // core record, so it degrades to "no pool signal" (hasPool stays null).
    // The canary's rethrowErrors is the exception: a swallowed features
    // outage would read as "pool not found on extra-features roll" — a
    // parser-regression label — instead of a provider failure.
    fetchManateePaoJson(`${MANATEE_PAO_FEATURES_URL}?parid=${encodeURIComponent(search.parcelId)}`, remainingMs)
      .catch((err) => { if (opts.rethrowErrors) throw err; return null; }),
    // Parcel-level classification evidence, fetched ONLY for multi-situs
    // matches: the DOR use code / land-use description / living-unit count
    // are what split a land-lease park (slim record) from a storefront
    // parcel (full commercial parse) — no building-type or address-count
    // heuristic can. Fail-open null → the slim default below.
    (search.situsCount || 1) > 1
      ? lookupCountyParcelAttributesById('Manatee', search.parcelId, { timeoutMs: remainingMs }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const parsed = parseManateePaoRecord({ address, search, land, buildings, features, parcelAttrs });
  // A multi-situs master-parcel match carries no per-unit facts BY DESIGN —
  // it must still ship: the roll vouched for the address, and the park
  // marker is what the panel surfaces instead of "not found on the roll".
  if (!hasAnyPropertyFact(parsed) && !parsed._multiSitusParcel) {
    logger.info('[county-property] Manatee PAO found parcel but no usable facts', {
      elapsedMs: Date.now() - t0,
    });
    return null;
  }

  const record = shapeAsPropertyRecord(parsed, address, 'manatee_pao');
  record._source = 'county';
  record._raw = {
    ...(record._raw || {}),
    _source: 'county',
    _provider: 'manatee_pao',
    parcelId: search.parcelId,
    situsAddress: search.situsAddress,
    postalCity: search.city,
    land,
    buildings,
    features,
  };
  if (parsed._multiSitusParcel) {
    record._raw.multiSitusParcel = {
      ...parsed._multiSitusParcel,
      parcelId: search.parcelId,
      situsAddress: search.situsAddress || null,
    };
  }
  record.addressLine1 = search.situsAddress || '';
  record.city = search.city || '';
  record.state = 'FL';
  record.county = 'Manatee';
  record._provider = 'manatee_pao';
  record._aiProviders = ['manatee_pao'];

  logger.info('[county-property] got Manatee PAO facts', {
    elapsedMs: Date.now() - t0,
    fields: Object.keys(parsed).filter((k) => parsed[k] != null && k !== 'source' && k !== 'confidence'),
  });
  return record;
}

async function lookupPropertyFromSarasotaPAO(address, options = {}) {
  if (!address || typeof address !== 'string' || address.trim().length < 5) return null;
  if (!shouldQuerySarasotaPAO(address, options.geoContext)) return null;

  const timeoutMs = positiveInt(options.timeoutMs || process.env.COUNTY_PROPERTY_TIMEOUT_MS, DEFAULT_COUNTY_TIMEOUT_MS);
  const t0 = Date.now();

  try {
    const search = await searchSarasotaParcel(address, timeoutMs, t0);
    if (!search?.parcelId || !search?.html) return null;
    return await fetchSarasotaParcelDetails(search, address, timeoutMs, t0);
  } catch (err) {
    logger.warn('[county-property] Sarasota PAO errored', {
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(err),
    });
    return null;
  }
}

// Detail half of the Sarasota lookup: takes a search match ({ parcelId,
// situsAddress, city, detailUrl, html }) — html is the parcel detail page —
// from either the PAO address search or a GIS parcel match.
async function fetchSarasotaParcelDetails(search, address, timeoutMs, t0 = Date.now(), opts = {}) {
  const buildingDetailHtml = await fetchSarasotaPrimaryBuildingDetail(search.html, timeoutMs, t0).catch((err) => {
    logger.warn('[county-property] Sarasota PAO building detail fetch failed', {
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(err),
    });
    // Canary exception (rethrowErrors): a swallowed building-detail outage
    // would read as missing-squareFootage — a parser-regression label —
    // instead of a provider failure.
    if (opts.rethrowErrors) throw err;
    return null;
  });
  const parsed = parseSarasotaPaoRecord({
    address,
    search,
    detailHtml: search.html,
    buildingDetailHtml,
  });
  if (!hasAnyPropertyFact(parsed)) {
    logger.info('[county-property] Sarasota PAO found parcel but no usable facts', {
      elapsedMs: Date.now() - t0,
    });
    return null;
  }

  const record = shapeAsPropertyRecord(parsed, address, 'sarasota_pao');
  record._source = 'county';
  record._raw = {
    ...(record._raw || {}),
    _source: 'county',
    _provider: 'sarasota_pao',
    parcelId: search.parcelId,
    situsAddress: search.situsAddress,
    postalCity: search.city,
    detailUrl: search.detailUrl,
  };
  record.addressLine1 = search.situsAddress || '';
  record.city = search.city || '';
  record.state = 'FL';
  record.county = 'Sarasota';
  record._provider = 'sarasota_pao';
  record._aiProviders = ['sarasota_pao'];

  logger.info('[county-property] got Sarasota PAO facts', {
    elapsedMs: Date.now() - t0,
    fields: Object.keys(parsed).filter((k) => parsed[k] != null && k !== 'source' && k !== 'confidence'),
  });
  return record;
}

async function lookupPropertyFromCharlottePAO(address, options = {}) {
  if (!address || typeof address !== 'string' || address.trim().length < 5) return null;
  if (!shouldQueryCharlottePAO(address, options.geoContext)) return null;

  const timeoutMs = positiveInt(options.timeoutMs || process.env.COUNTY_PROPERTY_TIMEOUT_MS, DEFAULT_COUNTY_TIMEOUT_MS);
  const t0 = Date.now();

  try {
    const search = await searchCharlotteParcel(address, timeoutMs, t0);
    if (!search?.parcelId) return null;
    return await fetchCharlotteParcelDetails(search, address, timeoutMs, t0);
  } catch (err) {
    logger.warn('[county-property] Charlotte PAO errored', {
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(err),
    });
    return null;
  }
}

// Detail half of the Charlotte lookup: takes a search match ({ parcelId,
// situsAddress, city, zipCode }) from either the GIS address search or a
// statewide-cadastral parcel match.
async function fetchCharlotteParcelDetails(search, address, timeoutMs, t0 = Date.now(), opts = {}) {
  const remainingMs = remainingCountyLookupMs(t0, timeoutMs);
  if (remainingMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;

  const [detailResult, ownershipResult] = await Promise.allSettled([
    fetchCountyText(charlotteRecordUrl(search.parcelId), remainingMs, {
      headers: {
        Referer: `${CHARLOTTE_PAO_BASE}/RPSearchEnter.asp`,
      },
    }),
    fetchCharlotteOwnership(search.parcelId, remainingMs),
  ]);
  if (detailResult.status === 'rejected') throw detailResult.reason;
  const detail = detailResult.value;
  const ownership = ownershipResult.status === 'fulfilled' ? ownershipResult.value : null;
  if (ownershipResult.status === 'rejected') {
    logger.warn('[county-property] Charlotte PAO ownership fetch failed', {
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(ownershipResult.reason),
    });
    // Canary exception (rethrowErrors): ownership GIS is Charlotte's ONLY
    // lotSize source, so a swallowed outage would read as "lotSize not
    // parsed" — a parser-regression label — instead of a provider failure.
    if (opts.rethrowErrors) throw ownershipResult.reason;
  }

  const parsed = parseCharlottePaoRecord({
    address,
    search,
    detailHtml: detail.text,
    ownership,
  });
  if (!hasAnyPropertyFact(parsed)) {
    logger.info('[county-property] Charlotte PAO found parcel but no usable facts', {
      elapsedMs: Date.now() - t0,
    });
    return null;
  }

  const record = shapeAsPropertyRecord(parsed, address, 'charlotte_pao');
  record._source = 'county';
  record._raw = {
    ...(record._raw || {}),
    _source: 'county',
    _provider: 'charlotte_pao',
    parcelId: search.parcelId,
    situsAddress: search.situsAddress,
    postalCity: parsed._situsCity,
    zipCode: parsed._situsZip,
    ownership: ownership?.attributes || null,
    detailUrl: charlotteRecordUrl(search.parcelId),
  };
  record.addressLine1 = search.situsAddress || '';
  record.city = parsed._situsCity || '';
  record.state = 'FL';
  record.zipCode = parsed._situsZip || '';
  record.county = 'Charlotte';
  record._provider = 'charlotte_pao';
  record._aiProviders = ['charlotte_pao'];

  logger.info('[county-property] got Charlotte PAO facts', {
    elapsedMs: Date.now() - t0,
    fields: Object.keys(parsed).filter((k) => parsed[k] != null && k !== 'source' && k !== 'confidence'),
  });
  return record;
}

async function lookupPropertyFromHillsboroughPAO(address, options = {}) {
  if (!address || typeof address !== 'string' || address.trim().length < 5) return null;
  if (!shouldQueryHillsboroughPAO(address, options.geoContext)) return null;

  const timeoutMs = positiveInt(options.timeoutMs || process.env.COUNTY_PROPERTY_TIMEOUT_MS, DEFAULT_COUNTY_TIMEOUT_MS);
  const t0 = Date.now();

  try {
    const search = await searchHillsboroughParcel(address, timeoutMs, t0);
    if (!search?.parcelId) return null;
    return await fetchHillsboroughParcelDetails(search, address, timeoutMs, t0);
  } catch (err) {
    logger.warn('[county-property] Hillsborough PAO errored', {
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(err),
    });
    return null;
  }
}

// Detail half of the Hillsborough lookup: takes a search match ({ parcelId
// (the HCPA pin), situsAddress, city }) from the BasicSearch address resolve
// or a caller that already holds the pin (canary golden parcel). One JSON
// fetch covers the whole CAMA record, so there is no nested degradable fetch
// here — a failure throws to the caller and never reads as parsed-but-empty
// (the rethrowErrors machinery the other counties need is unnecessary).
async function fetchHillsboroughParcelDetails(search, address, timeoutMs, t0 = Date.now()) {
  const remainingMs = remainingCountyLookupMs(t0, timeoutMs);
  if (remainingMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;

  const parcel = await fetchCountyJson(
    `${HILLSBOROUGH_PAO_PARCEL_URL}?pin=${encodeURIComponent(search.parcelId)}`,
    remainingMs,
    { headers: { Referer: `${HILLSBOROUGH_PAO_BASE}/propertysearch/` } },
  );

  const parsed = parseHillsboroughPaoRecord({ address, search, parcel });
  if (!hasAnyPropertyFact(parsed)) {
    logger.info('[county-property] Hillsborough PAO found parcel but no usable facts', {
      elapsedMs: Date.now() - t0,
    });
    return null;
  }

  const record = shapeAsPropertyRecord(parsed, address, 'hillsborough_pao');
  record._source = 'county';
  record._raw = {
    ...(record._raw || {}),
    _source: 'county',
    _provider: 'hillsborough_pao',
    parcelId: search.parcelId,
    folio: search.folio || null,
    situsAddress: search.situsAddress,
    postalCity: search.city,
  };
  record.addressLine1 = search.situsAddress || '';
  record.city = search.city || '';
  record.state = 'FL';
  record.county = 'Hillsborough';
  record._provider = 'hillsborough_pao';
  record._aiProviders = ['hillsborough_pao'];

  logger.info('[county-property] got Hillsborough PAO facts', {
    elapsedMs: Date.now() - t0,
    fields: Object.keys(parsed).filter((k) => parsed[k] != null && k !== 'source' && k !== 'confidence'),
  });
  return record;
}

// ONE registry row per county provider: the full by-address lookup, the
// search-only half (canary probe), and the address/zip eligibility gate
// live together so adding/renaming a county updates every path at once —
// a separate searcher map drifted-by-design and could leave a county's
// address-search path without canary coverage (codex #3230 r3). Function
// declarations hoist, so the references here bind at module load.
const COUNTY_PROVIDERS = [
  { county: 'MANATEE', lookup: lookupPropertyFromManateePAO, search: (address, timeoutMs) => searchManateeParcel(address, timeoutMs), shouldQuery: shouldQueryManateePAO },
  // Sarasota's search follows up with a detail-page fetch in production;
  // the canary probe stops at the validated search match (searchOnly).
  { county: 'SARASOTA', lookup: lookupPropertyFromSarasotaPAO, search: (address, timeoutMs) => searchSarasotaParcel(address, timeoutMs, Date.now(), { searchOnly: true }), shouldQuery: shouldQuerySarasotaPAO },
  { county: 'CHARLOTTE', lookup: lookupPropertyFromCharlottePAO, search: (address, timeoutMs) => searchCharlotteParcel(address, timeoutMs), shouldQuery: shouldQueryCharlottePAO },
  { county: 'HILLSBOROUGH', lookup: lookupPropertyFromHillsboroughPAO, search: (address, timeoutMs) => searchHillsboroughParcel(address, timeoutMs), shouldQuery: shouldQueryHillsboroughPAO },
];

async function lookupPropertyFromCountyRecords(address, options = {}) {
  const timeoutMs = positiveInt(options.timeoutMs || process.env.COUNTY_PROPERTY_TIMEOUT_MS, DEFAULT_COUNTY_TIMEOUT_MS);
  const geoContext = options.geoContext || null;
  const t0 = Date.now();
  const providers = COUNTY_PROVIDERS.map((provider) => ({
    county: provider.county,
    lookup: provider.lookup,
    rawEligible: provider.shouldQuery(address),
  }));

  // Try the geocoded county first so the shared time budget is spent on the
  // provider most likely to hit; the others still run as fallbacks (stable
  // sort keeps their relative order). County names only steer ordering inside
  // Florida — mirrors geoOpensCountyGate.
  const geoCounty = geoContext && !geoContext.partialMatch && geoContext.state === 'FL'
      && typeof geoContext.county === 'string'
    ? geoContext.county.trim().toUpperCase()
    : null;
  if (geoCounty) {
    providers.sort((a, b) => Number(b.county === geoCounty) - Number(a.county === geoCounty));
  }

  for (let index = 0; index < providers.length; index += 1) {
    const provider = providers[index];
    const remainingMs = remainingCountyLookupMs(t0, timeoutMs);
    if (remainingMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;

    // Positive-only contract: a provider opened ONLY by geo must not starve a
    // raw-address-matched fallback behind it. Cap it at half the budget so a
    // wrong/slow geo county still leaves the raw-matching county its turn.
    const rawFallbackWaiting = !provider.rawEligible
      && providers.slice(index + 1).some((later) => later.rawEligible);
    const providerTimeoutMs = rawFallbackWaiting
      ? Math.min(remainingMs, Math.ceil(timeoutMs / 2))
      : remainingMs;

    const record = await provider.lookup(address, { timeoutMs: providerTimeoutMs, geoContext }).catch((err) => {
      logger.warn('[county-property] provider lookup failed before AI fallback', {
        provider: provider.lookup.name,
        error: summarizeProviderError(err),
      });
      return null;
    });
    if (record) return record;
  }
  return null;
}

// County detail lookup keyed directly on a GIS parcel match — skips the
// brittle typed-address → PAO string search entirely. The point-in-polygon
// hit IS the address match, so the synthesized search object carries the
// FDOR situs fields instead of re-validating strings.
async function lookupPropertyFromCountyByParcel(parcel, address, options = {}) {
  if (!parcel?.paoParcelId || !parcel?.county) return null;
  const timeoutMs = positiveInt(options.timeoutMs || process.env.COUNTY_PROPERTY_TIMEOUT_MS, DEFAULT_COUNTY_TIMEOUT_MS);
  const t0 = Date.now();

  try {
    // The address-search callers of these helpers never pass opts — only
    // the by-parcel path threads rethrowErrors so the canary sees nested
    // provider failures (Manatee features, Sarasota building detail,
    // Charlotte ownership GIS) as throws instead of degraded-parse nulls.
    const helperOpts = { rethrowErrors: !!options.rethrowErrors };
    let record = null;
    if (parcel.county === 'Manatee') {
      record = await fetchManateeParcelDetails({
        parcelId: parcel.paoParcelId,
        situsAddress: parcel.situsAddress,
        city: parcel.situsCity,
      }, address, timeoutMs, t0, helperOpts);
    } else if (parcel.county === 'Sarasota') {
      const remainingMs = remainingCountyLookupMs(t0, timeoutMs);
      if (remainingMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;
      const detailUrl = sarasotaDetailUrl(parcel.paoParcelId);
      const detailHtml = (await fetchCountyText(detailUrl, remainingMs, {
        headers: { Referer: `${SARASOTA_PAO_BASE}/propertysearch/` },
      })).text;
      const situsAddress = extractSarasotaSitusAddress(detailHtml) || parcel.situsAddress;
      record = await fetchSarasotaParcelDetails({
        parcelId: parcel.paoParcelId,
        situsAddress,
        city: parcel.situsCity || extractCountyResultCity(situsAddress),
        detailUrl,
        html: detailHtml,
      }, address, timeoutMs, t0, helperOpts);
    } else if (parcel.county === 'Charlotte') {
      record = await fetchCharlotteParcelDetails({
        parcelId: parcel.paoParcelId,
        situsAddress: parcel.situsAddress,
        city: parcel.situsCity,
        zipCode: parcel.situsZip,
      }, address, timeoutMs, t0, helperOpts);
    } else if (parcel.county === 'Hillsborough') {
      // Keys on the HCPA pin. GIS/FDOR-derived parcels never carry one
      // (paoParcelIdFrom is digit-only; HCPA pins are alphanumeric), so in
      // production this branch stays dormant and the typed-address search
      // below decides — it fires for callers that supply the pin directly
      // (the canary's golden parcel). Single-fetch detail: helperOpts'
      // rethrowErrors is unnecessary because its only failure mode already
      // throws to this function's catch.
      record = await fetchHillsboroughParcelDetails({
        parcelId: parcel.paoParcelId,
        situsAddress: parcel.situsAddress,
        city: parcel.situsCity,
      }, address, timeoutMs, t0);
    }

    if (record) {
      record._raw = {
        ...(record._raw || {}),
        parcelMatch: 'gis_point',
        gisParcelId: parcel.parcelId,
      };
      logger.info('[county-property] resolved county record by GIS parcel', {
        county: parcel.county,
        elapsedMs: Date.now() - t0,
      });
    }
    return record;
  } catch (err) {
    // No parcel ID here — parcel IDs identify the exact customer property
    // (same PII rule as the parcel-gis logs).
    logger.warn('[county-property] by-parcel lookup errored', {
      county: parcel.county,
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(err),
    });
    // Production callers want null-on-error (caller falls back to other
    // providers). The canary passes rethrowErrors so a transient county-site
    // failure reads differently from a parsed-but-empty result.
    if (options.rethrowErrors) throw err;
    return null;
  }
}

// Conservative DOR use-code → property type map. Only codes with a single
// unambiguous estimator mapping; everything else stays null so live county /
// AI evidence decides (vacant, agricultural, and commercial ranges are
// deliberately unmapped).
const DOR_UC_PROPERTY_TYPES = {
  '001': 'Single Family',
  '003': 'Multifamily',
  '004': 'Condo',
  '008': 'Multifamily',
};

function dorUcPropertyType(code) {
  const normalized = String(code ?? '').trim().padStart(3, '0');
  return DOR_UC_PROPERTY_TYPES[normalized] || null;
}

// Building-sqft sanity bounds are TYPE-AWARE. The 15,000 residential cap is a
// guard against listing-scrape garbage (lot sqft in the living-area field),
// but commercial buildings routinely exceed it — the commercial pest pricer
// consumes footprints well past 15k (its own low-confidence flag sits at
// 30k), so a residential-only cap read every mid-size warehouse/office as
// "no source" and forced a manual quote the engine could have priced.
const BUILDING_SQFT_MIN = 500;
const RESIDENTIAL_BUILDING_SQFT_MAX = 15000;
const COMMERCIAL_BUILDING_SQFT_MAX = 200_000;

// Property types (normalizeCountyPropertyType / normalizeLookupPropertyType
// outputs) that price through the commercial lane and may carry a building
// bigger than any home.
const COMMERCIAL_BUILDING_PROPERTY_TYPES = new Set([
  'Commercial', 'Office', 'Retail', 'Warehouse', 'Restaurant', 'Medical Office',
  'School', 'Industrial', 'Government Municipal', 'Multifamily', 'Apartment',
  'HOA Common Area',
]);

function isCommercialBuildingType(propertyType) {
  return COMMERCIAL_BUILDING_PROPERTY_TYPES.has(String(propertyType || ''));
}

// County parcels signal commercial through the DOR use code (majors 10-39
// commercial, 40-49 industrial) or the county land-use description even when
// neither maps to an estimator property type ("Warehousing, Distribution"
// returns null from countyUseDescToPropertyType by design).
function dorCodeLooksCommercial(dorUseCode) {
  const major = parseInt(dorMajorCategory(dorUseCode), 10);
  return Number.isFinite(major) && major >= 10 && major <= 49;
}

function parcelLooksCommercial(parcel) {
  if (dorCodeLooksCommercial(parcel?.dorUseCode)) return true;
  return /warehous|industrial|commercial|office|retail|restaurant|store|shop|plaza|medical|clinic|hotel|motel|distribution/i
    .test(String(parcel?.landUseDescription || ''));
}

// Residential keeps today's reject-above-cap semantics (an oversized value in
// a residential record is garbage, not a big house). Commercial CLAMPS at the
// cap instead — mirroring the lot rule ("verified values above the public
// quote max are capped, not discarded") so a 270k sf distribution center
// prices at the cap rather than reading as "no square footage".
function coerceBuildingSqft(raw, commercial) {
  return coerceBuildingSqftDetailed(raw, commercial).pricingValue;
}

// The detailed form separates the FACT from the pricing bound: a 270k sf
// distribution center stays 270k in `actualValue` (the property record must
// never lie about the building) while `pricingValue` carries the public-quote
// clamp the legacy squareFootage field always applied.
function coerceBuildingSqftDetailed(raw, commercial) {
  const none = { actualValue: null, pricingValue: null, pricingAdjustment: null };
  if (!commercial) {
    const value = coerceInt(raw, BUILDING_SQFT_MIN, RESIDENTIAL_BUILDING_SQFT_MAX);
    // Residential keeps reject-above-cap semantics: an oversized value in a
    // residential record is scrape garbage (lot sqft in the living-area
    // field), not a big house — there is no real "actual" to preserve.
    return value == null ? none : { actualValue: value, pricingValue: value, pricingAdjustment: null };
  }
  if (raw == null) return none;
  const n = Number(String(raw).replace(/[^\d.]/g, ''));
  if (!Number.isFinite(n)) return none;
  const rounded = Math.round(n);
  if (rounded < BUILDING_SQFT_MIN) return none;
  if (rounded > COMMERCIAL_BUILDING_SQFT_MAX) {
    return { actualValue: rounded, pricingValue: COMMERCIAL_BUILDING_SQFT_MAX, pricingAdjustment: 'commercial_area_cap' };
  }
  return { actualValue: rounded, pricingValue: rounded, pricingAdjustment: null };
}

// Story counts are type-aware the same way building sqft is: a "6-story"
// single-family read is scrape garbage, but commercial / multifamily /
// association buildings routinely exceed 4 stories and clamping discarded
// the roll's own number.
const RESIDENTIAL_STORIES_MAX = 4;
const COMMERCIAL_STORIES_MAX = 60;

function coerceStoriesValue(raw, { commercial } = {}) {
  return coerceInt(raw, 1, commercial ? COMMERCIAL_STORIES_MAX : RESIDENTIAL_STORIES_MAX);
}

function coerceFirstBuildingSqft(values, commercial) {
  return coerceFirstBuildingSqftDetailed(values, commercial).pricingValue;
}

function coerceFirstBuildingSqftDetailed(values, commercial) {
  for (const value of values) {
    const parsed = coerceBuildingSqftDetailed(value, commercial);
    if (parsed.pricingValue != null) return parsed;
  }
  return { actualValue: null, pricingValue: null, pricingAdjustment: null };
}

// Shapes the FDOR cadastral attributes as a merge-ready evidence record.
// Weight 97 (cadastral): county-grade data on an annual vintage — it joins
// the merge as supporting evidence but never short-circuits live PAO / AI
// lookups (new construction outruns the roll).
// Shapes a parcel-GIS match (county roll layer OR FDOR statewide cadastral) as
// a merge-ready evidence record. A county GIS parcel (parcel.gisProvider set)
// carries the county land-use DESCRIPTION — "Half Duplex/Paired Villa",
// "Condominia" — which the conservative numeric DOR-code map can't split from a
// detached home, so the description wins the propertyType when present. The
// per-field weight comes from the source URL via classifyPropertySource: county
// GIS hosts score `county` (100), the FDOR statewide layer `cadastral` (97).
function buildCadastralRecord(parcel, address) {
  if (!parcel) return null;
  const isCountyGis = Boolean(parcel.gisProvider);
  const provider = parcel.gisProvider || 'fdor_cadastral';
  // A stacked-parcel association aggregate is ALWAYS Multifamily — never let
  // the "condo" wording in its synthesized land-use map to the residential
  // Condo type, which would price 100k+ sf of association buildings as one
  // condo unit.
  const isAggregate = parcel.aggregated === true;
  const useDescType = isAggregate ? null : countyUseDescToPropertyType(parcel.landUseDescription);
  const cadastralType = isAggregate
    ? 'Multifamily'
    : (useDescType || dorUcPropertyType(dorMajorCategory(parcel.dorUseCode)));
  const commercialSized = isAggregate || isCommercialBuildingType(cadastralType) || parcelLooksCommercial(parcel);
  const sqftDetailed = coerceBuildingSqftDetailed(parcel.livingAreaSqft, commercialSized);
  const rawLotSqft = Number(parcel.lotSqft);
  const clampedLot = clampLotSqft(rawLotSqft);
  const actuals = {
    ...(sqftDetailed.pricingAdjustment ? { buildingAreaSqft: sqftDetailed.actualValue } : {}),
    ...(clampedLot != null && Number.isFinite(rawLotSqft) && Math.round(rawLotSqft) > clampedLot
      ? { lotSqft: Math.round(rawLotSqft) } : {}),
  };
  const parsed = {
    squareFootage: sqftDetailed.pricingValue,
    lotSize: clampedLot,
    yearBuilt: coerceInt(parcel.yearBuilt, 1900, new Date().getFullYear() + 1),
    // Association aggregates and commercial buildings are mid/high-rise
    // territory — clamping a known county story count to 4 would discard it
    // and force footprintUnknown (blank prefills + manual-review pricing) on
    // a building whose stories the roll actually knew. The residential cap
    // stays 4 (codex P2 #2721).
    stories: coerceStoriesValue(parcel.stories, { commercial: isAggregate || commercialSized }),
    propertyType: cadastralType,
    // County-assessed pool flag (tri-state). For a new build where county GIS is
    // the only public-record hit, this carries the pool into pest/mosquito
    // pricing instead of leaving it for vision to (maybe) catch.
    hasPool: parcel.poolFlag ?? null,
    // Assessed impervious sqft (Manatee GIS layer only) — lets the shadow
    // footprint-turf computation run for GIS-only records instead of waiting
    // on the PAO features scrape.
    imperviousAreaSf: parcel.imperviousAreaSf ?? null,
    source: parcel.sourceUrl || null,
    confidence: 'high',
    county: parcel.county,
    formattedAddress: [parcel.situsAddress, parcel.situsCity, 'FL', parcel.situsZip].filter(Boolean).join(', ') || address,
  };
  if (Object.keys(actuals).length) parsed._actuals = actuals;
  if (!hasAnyPropertyFact(parsed)) return null;

  const record = shapeAsPropertyRecord(parsed, address, provider);
  record._source = isCountyGis ? 'county' : 'cadastral';
  // The county land-use DESCRIPTION (not the numeric DOR code) produced the
  // type — the authoritative classification that splits paired villas / condos
  // from the generic "Single Family" the PAO building-type text and DOR code
  // both report. applyCountyGisTypeOverride uses this to let it win the type
  // field on a same-weight county-vs-county merge tie.
  record._typeFromUseDesc = Boolean(useDescType);
  record._raw = {
    ...(record._raw || {}),
    _source: record._source,
    _provider: provider,
    parcelId: parcel.parcelId,
    county: parcel.county,
    dorUseCode: parcel.dorUseCode,
    landUseDescription: parcel.landUseDescription || null,
    // `landUse` is the key commercialSignalText/detectCategory read: surface the
    // county description here so a county-GIS-only record whose use is
    // commercial / municipal / common-area routes to the manual commercial
    // quote path instead of defaulting to Single Family pricing — even when
    // countyUseDescToPropertyType returned null for it (codex P1). When the
    // parcel has NO description but its DOR major is commercial/industrial
    // (Sarasota stcd, FDOR cadastral), synthesize the signal — otherwise the
    // relaxed >15k building sqft rides into a residential/Single Family
    // profile with no commercial vote (codex P2 #2718).
    landUse: parcel.landUseDescription
      || (dorCodeLooksCommercial(parcel.dorUseCode)
        ? `DOR use code ${String(parcel.dorUseCode)} — commercial/industrial`
        : null),
    subdivision: parcel.subdivision || null,
    assessmentYear: parcel.assessmentYear ?? parcel.rollYear ?? null,
  };
  record.addressLine1 = parcel.situsAddress || '';
  record.city = parcel.situsCity || '';
  record.state = 'FL';
  record.zipCode = parcel.situsZip || '';
  record.county = parcel.county;
  record._aiProviders = [provider];
  if (isAggregate) {
    // Association-level unit total (detectCategory's unitCount>4 vote and the
    // per-unit commercial pricers read this). Bounded: a runaway aggregation
    // must not claim thousands of units off a bad layer response.
    record.unitCount = coerceInt(parcel.residentialUnits, 2, 2000) || 1;
    // Explicit authoritative evidence for the county aggregate (pre-push
    // codex P1): the merge only treats an EXPLICIT unitCount evidence entry
    // as real (the truthy-1 seed must never become evidence), and this
    // assignment happens after the record's evidence was built — without
    // the entry, an AI listing count would be the merge's only candidate
    // and could overwrite the county aggregate.
    if (record.unitCount > 1) {
      record._fieldEvidence = record._fieldEvidence || {};
      record._fieldEvidence.unitCount = [{
        field: 'unitCount',
        value: record.unitCount,
        provider,
        url: null,
        sourceType: 'county',
        sourceQuality: SOURCE_TYPE_WEIGHTS.county,
        providerConfidence: 'high',
      }];
    }
  }
  return record;
}

// Parcel matching trusts the point, so the point has to be trustworthy.
// ROOFTOP geocodes are trusted outright (subject to the situs-mismatch guard).
// RANGE_INTERPOLATED is exactly what a brand-new plat geocodes as — the one
// case the live county roll layer exists for — so it may TRY the point
// lookup, but the caller only keeps the parcel on a POSITIVE situs
// house-number match (an interpolated point can land on a neighbor, and a
// wrong parcel at county weight is far worse than the address search).
// Centroid/approximate results stay excluded.
// The county retrieval budget, and the most a point query can get out of it
// at the start of a lookup — shared with the replay harness so it waits
// exactly as long as the live call would.
function countyPropertyTimeoutMs() {
  return positiveInt(process.env.COUNTY_PROPERTY_TIMEOUT_MS, DEFAULT_COUNTY_TIMEOUT_MS);
}
function livePointQueryBudgetMs() {
  return Math.min(parcelGisTimeoutMs(), countyPropertyTimeoutMs());
}

function parcelGisPrecision(geoContext) {
  if (!geoContext
      || geoContext.partialMatch
      || !Number.isFinite(geoContext.lat)
      || !Number.isFinite(geoContext.lng)) return null;
  if (geoContext.locationType === 'ROOFTOP') return 'rooftop';
  if (geoContext.locationType === 'RANGE_INTERPOLATED') return 'interpolated';
  return null;
}

function canUseParcelGis(geoContext) {
  return parcelGisPrecision(geoContext) !== null;
}

// Attached AFTER mergePropertyRecords — the merge spreads only the
// top-scoring record, so metadata stamped on an input record can be
// silently dropped.
function attachParcelMeta(merged, parcel) {
  if (!merged || !parcel) return merged;
  merged._parcel = {
    parcelId: parcel.parcelId,
    paoParcelId: parcel.paoParcelId,
    county: parcel.county,
    situsAddress: parcel.situsAddress,
    situsCity: parcel.situsCity,
    situsZip: parcel.situsZip,
    polygon: parcel.polygon,
    polygonAreaSqft: parcel.polygonAreaSqft,
    lotSqft: parcel.lotSqft,
    dorUseCode: parcel.dorUseCode,
    // County land-use description — mergePropertyRecords keeps _raw from the
    // WINNING record only, so without this a PAO merge win drops the roll's
    // "Vacant Residential Platted" wording and the unassessed-vacant-parcel
    // detection loses its strongest signal.
    landUseDescription: parcel.landUseDescription ?? undefined,
    // Recorded plat/subdivision name — same merge-drop problem as
    // landUseDescription (the PAO facts record carries no subdivision). The
    // estimator engine's new-construction dig keys the subdivision-median
    // sqft query off this.
    subdivision: parcel.subdivision ?? undefined,
    residentialUnits: parcel.residentialUnits,
    // Read by termite-bait-walls.js: the county drawing may be missing a new cage.
    openPoolPermit: parcel.openPoolPermit,
    firstFloorUnderRoofSqft: parcel.firstFloorUnderRoofSqft,
    vintage: parcel.assessmentYear,
    // Stacked-parcel association aggregate extras (buildEnrichedProfile reads
    // buildingCount for the multi-building perimeter estimate).
    aggregated: parcel.aggregated === true || undefined,
    aggregateUnitParcels: parcel.aggregateUnitParcels ?? undefined,
    buildingCount: parcel.buildingCount ?? undefined,
    groundAreaSqft: parcel.groundAreaSqft ?? undefined,
    // Association-level living area — survives a merge a PAO unit record
    // wins, so the profile can prefer the aggregate dimensions (codex P2 r2).
    livingAreaSqft: parcel.livingAreaSqft ?? undefined,
    situsLines: parcel.situsLines ?? undefined,
    // Aggregates only: the house numbers whose row positively attests ONE
    // dwelling (county-parcel-gis soleUnitRows) — the numbers a typed
    // lookup resolves to the unit instead of the association. Persisted so
    // the cache can tell a resolvable aggregate from one the live path
    // deliberately kept (codex P1): an EMPTY list is a checked negative,
    // absent means the row predates the check.
    soleUnitHouseNumbers: parcel.soleUnitRows && typeof parcel.soleUnitRows === 'object'
      ? Object.keys(parcel.soleUnitRows)
      : undefined,
    // One unit resolved out of a stacked association (unitParcelFromAggregate):
    // the association totals, so the profile can explain why the lot is
    // blank and the operator can still quote the HOA when it is the client.
    association: parcel.association ?? undefined,
  };
  if (parcel.association) withholdAssociationLand(merged);
  return merged;
}

// A unit resolved out of a stacked association owns no land: the only lot
// any source can report for it is the association's common ground (the
// county's shared polygon, the PAO detail page's land figure, a listing's
// "lot" line). unitParcelFromAggregate nulls the cadastral lot, but the
// by-parcel PAO record and the AI fallback merge AFTER it and a positive
// lotSize from either outranks the null (codex P0) — so the FINAL merged
// record withholds the lot outright, with evidence that says why. Runs
// from attachParcelMeta, the last step of both county merge paths, so no
// later source can restore it. A tech-verified lot still wins: the route
// re-applies verified overrides after the lookup returns.
function withholdAssociationLand(merged) {
  if (!merged) return merged;
  const prior = merged._fieldEvidence?.lotSize;
  merged.lotSize = null;
  if (merged._actuals && typeof merged._actuals === 'object') {
    delete merged._actuals.lotSqft;
    if (merged._actuals._sourceTypes) delete merged._actuals._sourceTypes.lotSqft;
  }
  merged._fieldEvidence = {
    ...(merged._fieldEvidence || {}),
    lotSize: {
      value: null,
      confidence: 'high',
      sourceType: 'county',
      sourceLabel: 'association common ground — withheld',
      winningSource: null,
      winningProvider: null,
      score: 100,
      fieldVerify: false,
      withheld: 'association_common_ground',
      evidence: Array.isArray(prior?.evidence) ? prior.evidence : [],
    },
  };
  return merged;
}

// County roll knows the parcel but no BUILDING: vacant land use with no
// building facts. Two real states share this signature — a genuinely unbuilt
// lot, and the new-construction window (plat filed → CO → next roll posting)
// that Waves quotes constantly in Parrish / LWR / North River Ranch. The roll
// alone can't split them (codex P1), so callers must present it as
// "vacant/unassessed, possibly new construction" and let the customer
// conversation resolve it. Every remote source inherits the same county lag,
// so the missing sqft/stories/yearBuilt need the customer's plan numbers,
// not another provider. Returns the vacant evidence (drives flag copy and
// the short cache TTL in lookup-cache) or null.
// Live probe 2026-07-15 against a just-platted Manatee parcel (2026 Parrish
// subdivision): CUR_MAN_LUC_DESC "Vacant Residential Platted (1554)",
// CUR_DOR_LUC_CODE '00', every BLDG_* field null, lot sqft on the roll.
// Land-lease mobile-home park master parcel on the GIS side: FL DOR major
// use code 28 ("mobile home parks") or an explicit park land-use
// description. The park business owns ONE parcel; the homes are
// tenant-owned and never on the real-property roll, so parcel-level facts
// must not price a home — and major 28 sits inside the commercial band
// (dorCodeLooksCommercial), so an unguarded park parcel would even route a
// resident's quote down the commercial lane. Association aggregates are a
// different shape (stacked unit parcels) and keep their own lane.
function isMobileHomeParkParcel(parcel) {
  if (!parcel || parcel.aggregated === true) return false;
  if (/mobile\s*home\s*park/i.test(String(parcel.landUseDescription || ''))) return true;
  // FL DOR code 28 covers BOTH mobile-home parks and commercial parking
  // lots — the code alone must never reclassify a parking lot as a park
  // (which would discard its valid commercial facts and stamp a false
  // land-lease flag). Residential units on the roll are the corroboration:
  // parking lots carry zero.
  const major = parseInt(dorMajorCategory(parcel.dorUseCode), 10);
  return major === 28 && Number(parcel.residentialUnits) > 0;
}

// Association common land (greenbelt, pond, entry tract): FL DOR code 09
// "Residential Common Elements/Areas", or the county's own land-use text.
// No resident's home stands on it, so a home address whose geocode point
// lands inside one has matched the wrong parcel (live miss 2026-11-11: a
// new-plat Parrish home landed on the community's 18-acre common tract,
// sited to a bare road name, and the lead was saved as commercial).
function isCommonAreaParcel(parcel) {
  if (!parcel || parcel.aggregated === true) return false;
  if (/common\s*(?:area|element)/i.test(String(parcel.landUseDescription || ''))) return true;
  return parseInt(dorMajorCategory(parcel.dorUseCode), 10) === 9;
}

// The multiSitusParcel signal a park GIS parcel contributes once its
// parcel-level facts are dropped — mirrors the address-search marker so
// both paths converge on the same panel flag.
function mobileHomeParkSignalFromParcel(parcel) {
  if (!isMobileHomeParkParcel(parcel)) return null;
  return {
    situsCount: Math.max(2, Number(parcel.residentialUnits) || 0),
    parcelId: parcel.paoParcelId || parcel.parcelId || null,
    situsAddress: null,
    // Positive park evidence (DOR 28 / park land use) — the flag copy must
    // say "park" even when residentialUnits was unavailable and situsCount
    // fell back to 2, which would otherwise read as duplex scale.
    parkConfirmed: true,
  };
}

// The COUNTY ROLL's own vacancy verdict, read from the parcel/raw evidence
// alone — independent of the merged dimension fields, which a listing, an
// AI provider, or a tech-verified override can fill while the roll still
// carries no building. Returns the vacant evidence or null.
function countyRollVacant(record) {
  if (!record) return null;
  const parcel = record._parcel || {};
  const raw = record._raw || {};
  // _raw.landUse joins the read: preserveCountyGisLandUse parks the county
  // vacancy text THERE (not landUseDescription) when a PAO record wins the
  // merge, and rows cached before _parcel carried landUseDescription have no
  // other surviving copy — without it the read-side short TTL never evicts
  // exactly those old 180-day vacant rows (codex P2 #2749). The synthesized
  // commercial form ("DOR use code 10 — commercial/industrial") never
  // contains "vacant", so it can't false-positive here.
  const landUseDescription = parcel.landUseDescription
    || raw.landUseDescription
    || raw.landUse
    || null;
  // FL DOR major 00 = vacant residential — '00' (Manatee), '000' (FDOR
  // statewide), '0000' (Sarasota county form). The description regex covers
  // parcels whose code didn't come back (Charlotte ownership layer).
  const dorDigits = String(parcel.dorUseCode ?? raw.dorUseCode ?? '').replace(/\D/g, '');
  const vacantByCode = dorDigits.length > 0 && Number(dorDigits) === 0;
  const vacantByDesc = /\bvacant\b/i.test(String(landUseDescription || ''));
  if (!vacantByCode && !vacantByDesc) return null;
  return {
    landUseDescription,
    dorUseCode: parcel.dorUseCode ?? raw.dorUseCode ?? null,
    subdivision: raw.subdivision || null,
  };
}

function detectUnassessedVacantParcel(record) {
  if (!record) return null;
  // Any building fact means the roll (or a stronger source, incl. a tech
  // verified override) knows the home — not the pending-roll window.
  if (record.squareFootage || record.yearBuilt) return null;
  return countyRollVacant(record);
}

// Sanitization is restricted to builds this recent — see the demolition
// note inside detectStaleImageryTurfConflict.
const STALE_IMAGERY_NEW_CONSTRUCTION_MAX_AGE_YEARS = 3;

// The inverse of the vacant-parcel window: the county roll assesses a
// COMPLETED building but the satellite vision pass measured an empty lot —
// an explicit 0 for BOTH treatable turf and impervious surface. With an
// assessed structure on the parcel, 0% impervious cover is internally
// impossible (the roof alone is impervious), so those zeros describe the
// IMAGERY, not the property: the tiles predate construction (Static Maps
// carries no capture date to compare against — this contradiction is the
// only freshness signal available) or missed the parcel. A genuine no-lawn
// property (paved / rock / artificial turf) reads HIGH impervious with the
// structure visible, so a confirmed vision 0 never trips this — that
// explicit-zero-is-a-measurement rule stays intact. Prod sweep 2026-07-30:
// 33 of 229 cached lookups matched, every sampled one a 2024–26 build in
// Parrish / Palmetto / LWR / Sarasota. Returns the conflict evidence
// (drives the profile sanitization + HIGH verify flag in
// buildEnrichedProfile and the short cache TTL in lookup-cache) or null.
function detectStaleImageryTurfConflict(record, ai) {
  if (!record || !ai) return null;
  const countySqFt = Number(record.squareFootage);
  if (!Number.isFinite(countySqFt) || countySqFt <= 0) return null;
  // The building evidence must be AUTHORITATIVE: merged records also carry
  // listing- and AI-sourced values, and a vacant-roll parcel with a stale
  // listing sqft would slip past detectUnassessedVacantParcel (it returns
  // early on any positive squareFootage) — discarding vision zeros that
  // are the CORRECT reading of a bare lot (codex P1 #3098). Same trust bar
  // as the route's trustedCountyTurfCeiling (COUNTY_DIM_SOURCES), accepting
  // both _fieldEvidence shapes: merged `{ sourceType }` and raw
  // single-source `[items]`. The bar applies to BOTH load-bearing facts:
  // squareFootage (a building exists) and yearBuilt (it is a recent build)
  // — a county-sourced old building with a listing/AI-sourced recent year
  // must stay ambiguous (pre-push P1 #3098). Prod sweep 2026-07-30: the
  // county-sourced contradiction rows all carry county yearBuilt evidence,
  // so the gate keeps the real class covered.
  const authoritativeEvidence = (field) => {
    const entry = record._fieldEvidence?.[field];
    const sourceType = Array.isArray(entry) ? entry[0]?.sourceType : entry?.sourceType;
    return ['county', 'cadastral', 'verified'].includes(String(sourceType || '').toLowerCase());
  };
  if (!authoritativeEvidence('squareFootage')) return null;
  // Belt: a vacant-roll parcel carrying a defaulted dimension is the OTHER
  // window (imagery may be the fresher source there) — never both.
  if (detectUnassessedVacantParcel(record)) return null;
  // Only a RECENT build proves which side of the contradiction is stale
  // (codex P2 #3098): against an old assessed home, bare-land vision can be
  // the CORRECT reading of a demolition/teardown — the roll carries no
  // demolition signal to tell them apart. Ambiguous (old, unknown, or
  // non-authoritative yearBuilt) contradictions keep the explicit vision
  // zeros — the right answer for a teardown — under the existing
  // explicit-zero rule.
  if (!authoritativeEvidence('yearBuilt')) return null;
  const yearBuilt = Number(record.yearBuilt);
  const currentYear = new Date().getFullYear();
  if (!Number.isFinite(yearBuilt)
    || yearBuilt < currentYear - STALE_IMAGERY_NEW_CONSTRUCTION_MAX_AGE_YEARS
    || yearBuilt > currentYear + 1) {
    return null;
  }
  // Both zeros must be EXPLICIT — null/undefined means "not measured" and
  // Number(null) === 0 would false-positive on it.
  const explicitZero = (value) => value === 0 || value === '0';
  if (!explicitZero(ai.estimatedTurfSf)) return null;
  const impervious = ai.imperviousSurfacePercent ?? ai.imperviosSurfacePercent;
  if (!explicitZero(impervious)) return null;
  return {
    countySqFt,
    yearBuilt,
  };
}

// The vacant-roll twin of detectStaleImageryTurfConflict: the county roll
// carries NO building (unassessed vacant parcel — the new-construction
// window) and the satellite pass measured bare land (explicit 0 turf AND 0
// impervious). Whether the lot is truly unbuilt or the tiles predate a
// finished home, nobody prices lawn or mosquito work on a dirt reading:
// the zeros are the IMAGERY's state, not a measurement of a lawn a customer
// is asking to treat. Same explicit-zero rule as the stale-imagery guard —
// null/undefined is "not measured" — and a bare-land reading with the roll
// showing a home stays with that guard (this one only fires when it can't).
// Returns the vacant evidence (drives the profile sanitization + HIGH verify
// flag in buildEnrichedProfile) or null.
function detectVacantRollBareLandImagery(record, ai) {
  if (!record || !ai) return null;
  // The ROLL's verdict, not the merged record's: a listing/AI square footage
  // or a tech-verified size can fill the dimensions while the county still
  // carries no building — and the stale-imagery guard refuses those
  // non-authoritative / year-less cases, so the zeros would otherwise stay
  // trusted (Codex r2 P1 on #4639).
  const vacant = countyRollVacant(record);
  if (!vacant) return null;
  // A COUNTY-assessed building beside a vacant classification is a teardown
  // / demolition, not the new-construction window: the bare-land zeros are
  // then the correct reading (the stale-imagery guard declines that old-
  // building case on purpose). Listing / AI / verified dimensions stay
  // ignored, as intended (Codex r4 P2 #4639).
  const countySourced = (field) => {
    const entry = record._fieldEvidence?.[field];
    const sourceType = Array.isArray(entry) ? entry[0]?.sourceType : entry?.sourceType;
    return ['county', 'cadastral'].includes(String(sourceType || '').toLowerCase());
  };
  if ((Number(record.squareFootage) > 0 && countySourced('squareFootage'))
      || (Number(record.yearBuilt) > 0 && countySourced('yearBuilt'))) return null;
  const explicitZero = (value) => value === 0 || value === '0';
  if (!explicitZero(ai.estimatedTurfSf)) return null;
  const impervious = ai.imperviousSurfacePercent ?? ai.imperviosSurfacePercent;
  if (!explicitZero(impervious)) return null;
  return { landUseDescription: vacant.landUseDescription || null };
}

// Non-detached residential types the county land-use description captures but
// the PAO building-type text / numeric DOR code flatten to "Single Family".
const COUNTY_GIS_SPECIFIC_TYPES = new Set(['Townhome', 'Interior Townhome', 'Condo', 'Duplex', 'Multifamily']);

// mergePropertyRecords keeps _raw from the WINNING record, so when a PAO record
// wins the tie the county GIS land-use description is dropped — and a commercial
// / municipal / common-area GIS use would no longer reach detectCategory (which
// reads _raw.landUse), letting a generic PAO type price the parcel as
// residential. Carry the GIS land-use onto the merged record (append, never
// clobber) so the commercial-routing signal survives regardless of which record
// won. No-op for FDOR parcels (no landUse). (codex P1)
function preserveCountyGisLandUse(merged, cadastralRecord) {
  const gisLandUse = cadastralRecord?._raw?.landUse;
  if (!merged || !gisLandUse) return merged;
  merged._raw = merged._raw || {};
  const existing = merged._raw.landUse;
  if (!existing) {
    merged._raw.landUse = gisLandUse;
  } else if (!String(existing).toLowerCase().includes(String(gisLandUse).toLowerCase())) {
    merged._raw.landUse = `${existing} ${gisLandUse}`;
  }
  return merged;
}

// Same merge-survival problem as the GIS land-use description: the slim
// master-parcel county record carries no facts, so it almost never wins the
// merge — and the park signal would drop exactly when AI records fill the
// numbers in. Copy it onto the merged record (never clobber).
function preserveMultiSitusParcelSignal(merged, countyRecord) {
  return stampMultiSitusParcelSignal(merged, countyRecord?._raw?.multiSitusParcel);
}

function stampMultiSitusParcelSignal(merged, signal) {
  if (!merged || !signal) return merged;
  merged._raw = merged._raw || {};
  if (!merged._raw.multiSitusParcel) merged._raw.multiSitusParcel = signal;
  return merged;
}

// Multi-situs master parcel marker (set by the Manatee PAO search when the
// typed address matched one situs line of a parcel that carries many —
// land-lease mobile-home parks are the common case). Stronger per-unit
// sources (a listing, a tech override) don't clear it: the ROLL still can't
// vouch for per-unit dimensions.
function detectMultiSitusMasterParcel(record) {
  const signal = record?._raw?.multiSitusParcel;
  if (!signal || !(signal.situsCount > 1)) return null;
  return signal;
}

// Pre-marker park rows in the lookup cache: a record whose stored GIS
// parcel meta (or preserved land-use text) classifies as a mobile-home park
// but which lacks the multiSitusParcel marker was cached BEFORE the park
// guards shipped — its dimensions/classification can be park-wide, and its
// cadastral/hybrid source shape keeps it out of the roll-miss short TTL.
// The cache treats such rows as expired. Post-guard lookups can never
// produce this shape: a park GIS parcel is nulled before attachParcelMeta
// and every park-classified record carries the marker, so this cannot
// re-expire fresh rows in a loop.
function isPreMarkerParkRecord(record) {
  if (!record || record._raw?.multiSitusParcel) return false;
  if (isMobileHomeParkParcel(record._parcel)) return true;
  return /mobile\s*home\s*park/i.test(String(record._raw?.landUse || ''));
}

// Same survival problem as the land-use description: the merge spreads only
// the winning record, so when the live PAO record wins the tie its (usually
// null — the features scrape is Manatee-detail-only) imperviousAreaSf drops
// the GIS layer's assessed figure and the footprint-turf shadow loses its
// impervious term. Backfill-only — a real PAO features value always wins.
function preserveCountyGisImpervious(merged, cadastralRecord) {
  if (!merged || cadastralRecord?.imperviousAreaSf == null) return merged;
  if (merged.imperviousAreaSf == null) merged.imperviousAreaSf = cadastralRecord.imperviousAreaSf;
  return merged;
}

// A merged type the GIS description is allowed to UPGRADE — blank, or the
// generic residential label the PAO building-type text / DOR code report for
// everything (the exact value a paired villa or condo gets flattened to).
function isGenericResidentialType(value) {
  if (isMissingPropertyValue(value)) return true;
  return /^(single\s*family|single-family|residential|sfr)\b/i.test(String(value).trim());
}

// Field-specific override for propertyType only. The merge caps every county
// source at the same score, so a same-weight PAO record (generic "Single
// Family") wins the tie over the county GIS record by input order — losing the
// specific classification the county roll carries, whether from the land-use
// DESCRIPTION ("Half Duplex/Paired Villa") or the DOR major category (04 condo /
// 08 multifamily, the only type signal Sarasota's code-only layer has). When the
// county GIS record (weight 100, the source that ties the PAO) has a specific
// type, let it win the TYPE field ONLY when the merged value is blank or generic
// residential; every other field keeps the normal merge (PAO's live sqft/year
// untouched). It never overwrites an already-specific merged type (another live
// county/AI "Condo", "Duplex", "Commercial", …) — that genuine conflict is left
// as-is but flagged for verification. FDOR cadastral (weight 97) is excluded: it
// loses the merge on score, so it must not override here.
function applyCountyGisTypeOverride(merged, cadastralRecord) {
  if (!merged || cadastralRecord?._source !== 'county') return merged;
  const gisType = cadastralRecord.propertyType;
  if (isMissingPropertyValue(gisType) || !COUNTY_GIS_SPECIFIC_TYPES.has(gisType)) return merged;
  if (!isMissingPropertyValue(merged.propertyType)
      && normalizeEvidenceValue(merged.propertyType) === normalizeEvidenceValue(gisType)) return merged;

  // Merged type is already specific AND disagrees — don't overwrite one
  // specific source with another; surface the conflict for operator review.
  if (!isGenericResidentialType(merged.propertyType)) {
    if (merged._fieldEvidence?.propertyType) {
      merged._fieldEvidence.propertyType.disagreement = true;
      merged._fieldEvidence.propertyType.fieldVerify = true;
      merged._dataQuality = buildPropertyDataQuality(merged._fieldEvidence, merged._aiProviders || []);
    }
    return merged;
  }

  // Blank / generic residential → upgrade to the specific county classification.
  merged.propertyType = gisType;
  const gisEvidence = cadastralRecord._fieldEvidence?.propertyType?.[0];
  if (merged._fieldEvidence) {
    const prior = merged._fieldEvidence.propertyType;
    merged._fieldEvidence.propertyType = {
      value: gisType,
      confidence: 'high',
      sourceType: 'county',
      sourceLabel: SOURCE_TYPE_LABELS.county,
      winningSource: gisEvidence?.url || null,
      winningProvider: gisEvidence?.provider || cadastralRecord._provider || null,
      score: SOURCE_TYPE_WEIGHTS.county,
      disagreement: Boolean(prior && !isMissingPropertyValue(prior.value)
        && normalizeEvidenceValue(prior.value) !== normalizeEvidenceValue(gisType)),
      fieldVerify: false,
      evidence: [
        { field: 'propertyType', value: gisType, provider: gisEvidence?.provider || cadastralRecord._provider || null, url: gisEvidence?.url || null, sourceType: 'county', sourceQuality: SOURCE_TYPE_WEIGHTS.county, confidence: 'high' },
        ...((prior?.evidence) || []),
      ],
    };
    merged._dataQuality = buildPropertyDataQuality(merged._fieldEvidence, merged._aiProviders || []);
  }
  return merged;
}

async function lookupPropertyFromAI(address) {
  if (!process.env.ANTHROPIC_API_KEY) {
    logger.info('[ai-property] skipped — ANTHROPIC_API_KEY not set');
    return null;
  }
  if (!address || typeof address !== 'string' || address.trim().length < 5) {
    logger.warn('[ai-property] skipped — address missing or too short');
    return null;
  }

  const timeoutMs = positiveInt(process.env.AI_PROPERTY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const maxSearches = positiveInt(process.env.AI_PROPERTY_MAX_SEARCHES, DEFAULT_MAX_SEARCHES);

  const t0 = Date.now();
  logger.info('[ai-property] calling Claude with web_search', {
    model: MODELS.WORKHORSE,
    timeoutMs,
    maxSearches,
  });

  try {
    const Anthropic = require('@anthropic-ai/sdk');
    // maxRetries: 0 — a retry re-runs the full web_search budget; avoid the
    // default 2x-3x cost/latency multiplier on transient errors (degrades to null).
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });

    const resp = await ledgerCall('anthropic', MODELS.WORKHORSE, () => client.messages.create({
      model: MODELS.WORKHORSE,
      // 8192 ceiling via anthropicMaxTokens(MODELS.WORKHORSE, 1536): WORKHORSE resolves to models with adaptive thinking on
      // by default, and max_tokens caps thinking + text TOGETHER. At 1536 the
      // thinking spend across 5 web searches exhausted the budget before the
      // JSON was written ("no text block in response", live 2026-07-27).
      max_tokens: anthropicMaxTokens(MODELS.WORKHORSE, 1536),
      tools: [{
        type: 'web_search_20250305',
        name: 'web_search',
        max_uses: maxSearches,
      }],
      messages: [{
        role: 'user',
        content: buildPropertyPrompt(address),
      }],
    }, { timeout: timeoutMs }), { laneId: 'property_trio' });

    const elapsedMs = Date.now() - t0;
    const textBlock = (resp.content || []).filter((b) => b.type === 'text').pop();
    if (!textBlock?.text) {
      ledgerCallRejected(resp, 'empty_text');
      logger.warn('[ai-property] no text block in response', {
        elapsedMs,
        blockTypes: (resp.content || []).map((b) => b.type),
      });
      return null;
    }

    const parsed = parsePropertyJSON(textBlock.text);
    if (!parsed) {
      ledgerCallRejected(resp, 'invalid_json');
      logger.warn('[ai-property] could not parse JSON', {
        elapsedMs,
        textLength: textBlock.text.length,
      });
      return null;
    }

    // If Claude found nothing useful (every numeric field null), bail so the
    // caller falls through to satellite-only estimation rather than building
    // an enriched profile around a meaningless object.
    if (!hasAnyPropertyFact(parsed)) {
      logger.info('[ai-property] no facts found by AI', {
        elapsedMs,
        confidence: parsed.confidence,
        source: parsed.source,
      });
      return null;
    }

    logger.info('[ai-property] got facts', {
      elapsedMs,
      confidence: parsed.confidence,
      source: parsed.source,
      fields: factFieldNames(parsed),
    });

    return shapeAsPropertyRecord(parsed, address, 'claude');
  } catch (err) {
    logger.warn('[ai-property] errored', {
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(err),
    });
    return null;
  }
}

async function lookupPropertyFromOpenAI(address) {
  if (!process.env.OPENAI_API_KEY) {
    logger.info('[ai-property] skipped OpenAI — OPENAI_API_KEY not set');
    return null;
  }
  if (!address || typeof address !== 'string' || address.trim().length < 5) {
    logger.warn('[ai-property] skipped OpenAI — address missing or too short');
    return null;
  }

  // OpenAI web_search property lookups routinely need >30s; the shared
  // DEFAULT_TIMEOUT_MS (30s) was aborting nearly every call. Use a 60s default
  // for this path specifically (still overridable via AI_PROPERTY_TIMEOUT_MS).
  const timeoutMs = positiveInt(process.env.AI_PROPERTY_TIMEOUT_MS, 60000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();

  try {
    logger.info('[ai-property] calling OpenAI with web_search', {
      model: OPENAI_PROPERTY_MODEL,
      timeoutMs,
    });

    const data = await ledgerFetchJson('openai', OPENAI_PROPERTY_MODEL, () => fetch(OPENAI_RESPONSES_API, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: OPENAI_PROPERTY_MODEL,
        tools: [{
          type: 'web_search_preview',
          user_location: {
            type: 'approximate',
            country: 'US',
            region: 'Florida',
            timezone: 'America/New_York',
          },
        }],
        tool_choice: 'auto',
        include: ['web_search_call.action.sources'],
        input: buildPropertyPrompt(address),
      }),
    }).finally(() => clearTimeout(timer)), { laneId: 'property_trio' });
    const text = extractOpenAIText(data);
    const parsed = text ? parsePropertyJSON(text) : null;
    if (!parsed) {
      ledgerCallRejected(data, text ? 'invalid_json' : 'empty_text');
      logger.warn('[ai-property] OpenAI could not parse JSON', {
        elapsedMs: Date.now() - t0,
        textLength: (text || '').length,
      });
      return null;
    }
    if (!hasAnyPropertyFact(parsed)) {
      logger.info('[ai-property] OpenAI found no usable facts', {
        elapsedMs: Date.now() - t0,
        confidence: parsed.confidence,
        source: parsed.source,
      });
      return null;
    }
    const record = shapeAsPropertyRecord(parsed, address, 'openai');
    record._aiSources = extractOpenAISources(data).map((source) => {
      const meta = classifyPropertySource(source.url);
      return { ...source, sourceType: meta.type, sourceQuality: meta.weight };
    });
    if (!record._aiSourceUrl && record._aiSources.length) record._aiSourceUrl = record._aiSources[0].url;
    refreshRecordSourceEvidence(record);
    // How long a success took, as the Claude leg logs it. Every failure of
    // this leg already logs its time; without this line the wait the leg
    // adds to a lookup cannot be read from the logs (owner 2026-11-19).
    logger.info('[ai-property] OpenAI got facts', {
      elapsedMs: Date.now() - t0,
      confidence: confidenceLabel(parsed),
      fields: factFieldNames(parsed),
    });
    return record;
  } catch (err) {
    clearTimeout(timer);
    logger.warn('[ai-property] OpenAI errored', {
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(err),
    });
    return null;
  }
}

async function lookupPropertyFromGemini(address) {
  if (!process.env.GEMINI_API_KEY) {
    logger.info('[ai-property] skipped Gemini — GEMINI_API_KEY not set');
    return null;
  }
  if (!address || typeof address !== 'string' || address.trim().length < 5) {
    logger.warn('[ai-property] skipped Gemini — address missing or too short');
    return null;
  }

  const timeoutMs = positiveInt(process.env.AI_PROPERTY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();

  try {
    logger.info('[ai-property] calling Gemini with googleSearch', {
      model: GEMINI_PROPERTY_MODEL,
      timeoutMs,
    });

    const data = await ledgerFetchJson('gemini', GEMINI_PROPERTY_MODEL, () => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_PROPERTY_MODEL}:generateContent`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: buildPropertyPrompt(address) }] }],
        tools: [{ googleSearch: {} }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 2048,
        },
      }),
    }).finally(() => clearTimeout(timer)), { laneId: 'property_trio' });
    const text = extractGeminiText(data);
    const parsed = text ? parsePropertyJSON(text) : null;
    if (!parsed) {
      ledgerCallRejected(data, text ? 'invalid_json' : 'empty_text');
      logger.warn('[ai-property] Gemini could not parse JSON', {
        elapsedMs: Date.now() - t0,
        textLength: (text || '').length,
      });
      return null;
    }
    if (!hasAnyPropertyFact(parsed)) {
      logger.info('[ai-property] Gemini found no usable facts', {
        elapsedMs: Date.now() - t0,
        confidence: parsed.confidence,
        source: parsed.source,
      });
      return null;
    }
    // Success time: see the OpenAI leg.
    logger.info('[ai-property] Gemini got facts', {
      elapsedMs: Date.now() - t0,
      confidence: confidenceLabel(parsed),
      fields: factFieldNames(parsed),
    });
    return shapeAsPropertyRecord(parsed, address, 'gemini');
  } catch (err) {
    clearTimeout(timer);
    logger.warn('[ai-property] Gemini errored', {
      elapsedMs: Date.now() - t0,
      error: summarizeProviderError(err),
    });
    return null;
  }
}

// Leading house number of a street line, or null when it can't be compared:
// no leading number, or two consecutive number tokens (a "13500-13700"-style
// range situs normalizes to "13500 13700 ..." and is not comparable to a
// single typed number — guessing either bound would fire the guard on legit
// matches).
function leadingHouseNumber(address) {
  const line = normalizeCountyStreetLine(address);
  const match = line.match(/^(\d+)\s/);
  if (!match) return null;
  if (/^\d+\s+\d+(\s|$)/.test(line)) return null;
  return match[1];
}

// A GIS point match is only trusted when its situs house number agrees with
// the typed address. Apartment/condo complexes share one master parcel whose
// FDOR situs names a DIFFERENT building (live miss: "13649 Luxe Ave" landed
// on the complex parcel sited "13510 LUXE AVE APT 101" — 200k-sqft
// COMMERCIAL — so the wizard commercial-diverted a residential resident and
// the estimate displayed complex-level facts). Positive-only, like the geo
// gates: fires ONLY when BOTH sides expose a single clean leading house
// number and they differ; a missing or range number keeps today's behavior.
function situsHouseNumberMismatch(searchAddress, situsAddress) {
  const searchNumber = leadingHouseNumber(searchAddress);
  const situsNumber = leadingHouseNumber(situsAddress);
  if (!searchNumber || !situsNumber) return false;
  return searchNumber !== situsNumber;
}

// Association aggregate counterpart of the situs guards: the aggregate's
// situs is the MODAL building's address, but a lookup for ANY building in
// the association is a valid hit (codex P2 #2721: entering 1575 in a
// 1535/1555/1575 complex must not read as a wrong-building mismatch).
// Rooftop points keep the parcel unless the typed number is POSITIVELY
// outside the building set; interpolated points (a guess along the street)
// additionally require positive membership — mirroring the single-parcel
// exact-match rule.
// A typed unit/suite means the customer is ONE unit, not the association —
// aggregation must step aside so the PAO/address search resolves the unit
// record (codex P1 r3 #2721: "1555 Tarpon Center Dr #101" is a condo
// resident, not the commercial HOA).
// The optional period covers punctuated designators ("Apt. 101" / "Ste. 200")
// — without it the raw typed address slips past this guard while the
// normalized street comparison strips the unit anyway, so a condo-resident
// lookup would ride the association aggregate (codex P1 #2721). The set must
// cover everything stripUnitDesignators peels (LOT/TRLR included) — a
// designator that strips but doesn't flag matches the aggregate's base line
// and keeps the HOA for a unit-level lookup (codex P2 r8 #2721).
const SUBPREMISE_RE = /(?:\b(?:APT|APARTMENT|UNIT|STE|SUITE|BLDG|BUILDING|TRLR|RM|LOT)\b\.?\s*#?\s*[A-Z0-9-]+|#\s*[A-Z0-9-]+)/i;
// "FL" is both the floor designator and the state abbreviation, so it gets
// its own pattern: a value must follow AND must not be a zip — otherwise
// every "Venice FL 34285" would read as "floor 34285" and aggregation would
// never fire anywhere in Florida.
// A "FL" token straight after the house number (optionally one pre-direction)
// is the STATE ROAD, not a floor — live miss: a "<number> FL-70" storefront read as
// "floor 70", so a plaza address looked like a unit-level lookup. A real floor
// follows the street ("123 Main St Fl 3") or carries a '#' ("FL #2"), so the
// route position is excluded only for the bare form.
const FL_FLOOR_RE = /(?:(?<!^\s*\d+[A-Z]?\s+(?:(?:N|S|E|W|NE|NW|SE|SW|NORTH|SOUTH|EAST|WEST)\s+)?)\bFL\b\.?\s*|\bFL\b\.?\s*#\s*)(?!\d{5}(?:-\d{4})?\b)[A-Z0-9-]+/i;

function addressHasSubpremise(address) {
  const s = String(address || '');
  return SUBPREMISE_RE.test(s) || FL_FLOOR_RE.test(s);
}

function aggregateSitusVerdict(parcel, searchAddress, gisPrecision, typedAddress) {
  if (addressHasSubpremise(typedAddress) || addressHasSubpremise(searchAddress)) return 'drop';
  // Anchor to the ORIGINALLY TYPED address when one is supplied — Google can
  // snap a mistyped number onto one of the association's buildings, and the
  // canonical (snapped) address would then read as in-association (codex P2
  // r2 #2721). Same rule as situsHouseNumberExactMatch.
  const anchored = leadingHouseNumber(typedAddress) ? typedAddress : searchAddress;
  const typedNumber = leadingHouseNumber(anchored);

  // Membership by full "NUMBER STREET" line, not number alone: "1555 Harbor
  // Dr" must not ride a 1555 that only exists on Tarpon Center Dr, and a
  // bare trailing unit token ("1555 Tarpon Center Dr 101") means a UNIT
  // lookup — both fall back to the address search (codex P2s r4 #2721).
  const situsLines = Array.isArray(parcel?.situsLines) ? parcel.situsLines : [];
  if (typedNumber && situsLines.length) {
    const typedLine = stripUnitDesignators(normalizeCountyStreetLine(anchored));
    // County situs lines get the same designator strip as the typed side —
    // a labeled unit ("13510 LUXE AVE APT 101") that rides a cached
    // aggregate built before the aggregation-side strip must not read as a
    // different street and drop the association (codex P2 #2721).
    const lineMatches = situsLines.some((line) => {
      const norm = stripUnitDesignators(normalizeCountyStreetLine(line));
      return norm === typedLine;
    });
    const extendsAsUnit = situsLines.some((line) => {
      const norm = stripUnitDesignators(normalizeCountyStreetLine(line));
      return typedLine.startsWith(`${norm} `) && /^\d[\w-]*$/.test(typedLine.slice(norm.length + 1));
    });
    if (extendsAsUnit) return 'drop'; // unit-level lookup, not the HOA
    if (!lineMatches) return 'drop'; // wrong street or number for this association
    if (aggregateSoleUnitRow(parcel, typedNumber)) return 'unit';
    return 'keep';
  }

  // No line data (defensive) — legacy number-only membership.
  const buildingNumbers = Array.isArray(parcel?.situsHouseNumbers)
    ? parcel.situsHouseNumbers.map(String)
    : [];
  const inAssociation = Boolean(typedNumber) && buildingNumbers.includes(String(typedNumber));
  if (typedNumber && buildingNumbers.length && !inAssociation) return 'drop';
  if (gisPrecision === 'interpolated' && !inAssociation) return 'drop';
  if (inAssociation && aggregateSoleUnitRow(parcel, typedNumber)) return 'unit';
  return 'keep';
}

// The typed house number names exactly ONE unit row in the stack — a
// paired-villa / townhome association where every home has its own street
// number but the county stacks all of them on one shared polygon. That
// number is as unit-identifying as a Unit/Apt token: the customer at it is
// ONE home, not the HOA, so the aggregate (association sums + the
// Multifamily commercial verdict) must step aside for the unit's own roll
// row. A building number shared by many "NUMBER STREET 101" units never
// keys a sole row (county-parcel-gis buildStackedAggregate), so the
// single-number condo building keeps today's association behavior.
function aggregateSoleUnitRow(parcel, houseNumber) {
  if (!parcel || !houseNumber) return null;
  return parcel.soleUnitRows?.[String(houseNumber)] || null;
}

// Condo unit folio (unit-scope ruling #8, GATE_CONDO_UNIT_FOLIO, off
// unless exactly 'true', read per call). Dark = a typed Apt/Unit on a
// stacked association drops the aggregate to the address search, as before.
// (typeof guard: suites that mock feature-gates without this reader read OFF.)
function condoUnitFolioEnabled() {
  return typeof condoUnitFolioLive === 'function' && condoUnitFolioLive() === true;
}

// Parent parcel (address-match PR 6, GATE_LOOKUP_BUSINESS_IDENTITY, off
// unless exactly 'true', read per call; typeof guard as above). A storefront
// with its own street number inside a plaza parcel fails the situs guard and
// its parcel is dropped — correctly: the plaza's building and lot are not
// the storefront's. But WHICH parcel the point sits in is still a fact: the
// storefront is one part of a larger commercial property. That fact alone
// is kept, as context, when every condition holds:
//  - the geocode is ROOFTOP (an interpolated point is a guess along the street);
//  - the point sits at least 5 m inside the parcel line (a point hugging the
//    line may belong to the neighbor);
//  - the parcel is a store / office / restaurant-type commercial parcel (DOR
//    majors 11–27) — never an apartment, condo or other residential master
//    parcel, which the situs guard exists to drop (the Luxe Ave shape);
//  - the typed address names no dwelling unit.
// Only identifying fields are kept. The parcel's lot and building figures
// never ride along, so they cannot reach a size or lot input.
const PARENT_PARCEL_MIN_EDGE_M = 5;
const PARENT_PARCEL_DOR_MIN = 11;
const PARENT_PARCEL_DOR_MAX = 27;

// Both gates, like the business-identity leg that reads the context
// (GATE_LOOKUP_BUSINESS_IDENTITY needs GATE_COMMERCIAL_SUITE_SIZING).
function parentParcelEnabled() {
  return typeof lookupBusinessIdentityLive === 'function' && lookupBusinessIdentityLive() === true
    && typeof commercialSuiteSizingLive === 'function' && commercialSuiteSizingLive() === true;
}

// Kept by EVERY live lookup while the gates are on, whoever asked: the cache
// row is shared by all callers, so what it holds must not depend on which
// caller filled it. Only the opted-in callers (the admin estimate tool's
// lookup, the estimator engine) ever read it; the route strips it from every
// other caller's response (property-lookup-v2.js).
// parcel-gis helpers behind typeof guards (suites that mock the module
// without them read "layer on" / "not inside").
function statewideParcelLayerDisabled() {
  const fn = require('./parcel-gis').isParcelGisDisabled;
  return typeof fn === 'function' && fn() === true;
}

// The county layer's own kill switch (county-parcel-gis.js isDisabled reads
// the same variable the same way): off, it returns null without asking.
function countyParcelLayerDisabled() {
  return process.env.COUNTY_PARCEL_GIS_DISABLED === '1' || process.env.COUNTY_PARCEL_GIS_DISABLED === 'true';
}

function pointInsideParcelPolygon(polygon, lng, lat) {
  const fn = require('./parcel-gis').pointInsidePolygon;
  return typeof fn === 'function' && fn(polygon, lng, lat) === true;
}

function parentParcelContext(parcel, { address, gisPrecision, point }) {
  if (!parentParcelEnabled() || !parcel || gisPrecision !== 'rooftop') return null;
  // The shared unit-address predicate: it sets a building designator aside
  // ("Bldg #2" is not a unit) and catches a bare trailing unit ("… Dr 201").
  if (addressMayNameUnit(address)) return null;
  const major = parseInt(dorMajorCategory(parcel.dorUseCode), 10);
  if (!Number.isFinite(major) || major < PARENT_PARCEL_DOR_MIN || major > PARENT_PARCEL_DOR_MAX) return null;
  const { pointToPolygonEdgeMeters } = require('./parcel-gis');
  if (typeof pointToPolygonEdgeMeters !== 'function') return null;
  // Inside first: the county layer can hand back a nearby parcel that does
  // not contain the point, and the edge distance alone is unsigned — 20 m
  // OUTSIDE the line (or inside a hole in the parcel) would read the same as
  // 20 m inside it.
  if (!pointInsideParcelPolygon(parcel.polygon, Number(point?.lng), Number(point?.lat))) return null;
  const edgeM = pointToPolygonEdgeMeters(parcel.polygon, Number(point?.lng), Number(point?.lat));
  if (edgeM === null || edgeM < PARENT_PARCEL_MIN_EDGE_M) return null;
  return {
    parcelId: parcel.parcelId || null,
    county: parcel.county || null,
    situsAddress: parcel.situsAddress || null,
    dorUseCode: parcel.dorUseCode || null,
    landUseDescription: parcel.landUseDescription || null,
    precision: gisPrecision,
    edgeDistanceM: Math.round(edgeM),
  };
}

// The buildings on a parent parcel, grouped by type and size, so staff can
// see which building of a campus the business may be in (an office park
// whose six buildings share one county address). Manatee only: its PAO
// building table is public per parcel. Context for the panel, never a size
// or price input: a building is not the business's space (owner ruling
// 2026-09-25, price a suite by the suite).
const PARENT_PARCEL_BUILDINGS_TIMEOUT_MS = 4000;
const PARENT_PARCEL_BUILDING_GROUPS_MAX = 8;

function groupParentParcelBuildings(table) {
  const rows = parsePaoRows(table);
  const groups = new Map();
  let total = 0;
  for (const row of rows) {
    const sqft = positiveInt(String(row.LivBus || '').replace(/,/g, ''), 0);
    if (!sqft) continue;
    const classification = String(row.Classification || '').trim() || 'BUILDING';
    const stories = positiveInt(row.Stories, 0) || null;
    const key = `${classification}|${stories || ''}|${sqft}`;
    const group = groups.get(key) || { classification, stories, sqft, count: 0 };
    group.count += 1;
    groups.set(key, group);
    total += 1;
  }
  if (!total) return null;
  const sorted = [...groups.values()].sort((a, b) => (b.count - a.count) || (a.sqft - b.sqft));
  return {
    total,
    groups: sorted.slice(0, PARENT_PARCEL_BUILDING_GROUPS_MAX),
    moreGroups: Math.max(0, sorted.length - PARENT_PARCEL_BUILDING_GROUPS_MAX),
  };
}

// Fail-open: an error or a non-Manatee parcel is simply no building list.
async function parentParcelBuildings(parentParcel) {
  if (!parentParcel?.parcelId || String(parentParcel.county || '').toLowerCase() !== 'manatee') return null;
  if (!/^\d+$/.test(String(parentParcel.parcelId))) return null;
  try {
    const table = await fetchManateePaoJson(
      `${MANATEE_PAO_BUILDINGS_URL}?parid=${encodeURIComponent(parentParcel.parcelId)}`,
      PARENT_PARCEL_BUILDINGS_TIMEOUT_MS,
    );
    return groupParentParcelBuildings(table);
  } catch (err) {
    logger.warn('[county-property] parent parcel building list unavailable', { error: summarizeProviderError(err) });
    return null;
  }
}

const TYPED_DWELLING_UNIT_RE = /(?:\b(?:APT|APARTMENT|UNIT)\b\.?\s*#?\s*|#\s*)([A-Z0-9-]+)/i;
const TYPED_BUILDING_RE = /\b(?:BLDG|BUILDING)\b\.?\s*#?\s*([A-Z0-9-]+)/i;
// Designators that are not a dwelling unit: a suite is commercial, and a
// lot / trailer / room is not a condo folio — those keep the drop.
const TYPED_NON_DWELLING_RE = /\b(?:STE|SUITE|LOT|TRLR|RM)\b/i;

// { line, unit, building } for a typed unit address, or null when it names
// no dwelling unit. The unit may sit anywhere ("123 Main St Apt 4",
// "123 Main St, Unit 4, Venice", "Unit 4, 123 Main St", "123 Main St #4");
// the line is the "NUMBER STREET" left once the designators are removed. A
// bare trailing number ("1555 Tarpon Center Dr 201") comes back with
// unit null and is decided against the county lines by the caller.
function typedDwellingUnit(address) {
  const raw = String(address || '');
  if (!raw.trim() || TYPED_NON_DWELLING_RE.test(raw)) return null;
  // Building first, removed whole, so "BLDG #2 UNIT 301" never reads its
  // "#2" as the unit.
  const bldgMatch = raw.match(TYPED_BUILDING_RE);
  const withoutBuilding = raw.replace(new RegExp(TYPED_BUILDING_RE.source, 'gi'), ' ');
  const unitMatch = withoutBuilding.match(TYPED_DWELLING_UNIT_RE);
  const street = withoutBuilding
    .replace(new RegExp(TYPED_DWELLING_UNIT_RE.source, 'gi'), ' ')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)[0] || '';
  const line = stripUnitDesignators(normalizeCountyStreetLine(street));
  if (!line) return null;
  return {
    line,
    unit: unitMatch ? normalizeUnitId(unitMatch[1]) : null,
    building: bldgMatch ? normalizeUnitId(bldgMatch[1]) : null,
  };
}

// Could this address name a condo unit? A labeled Apt/Unit/#, or a bare
// number right after the street suffix ("1555 Tarpon Center Dr 201"; a
// numbered route like "123 US 41" has no suffix before its number). The
// route reads it to decide which addresses carry the `_unitFolio` stamp and
// which cached rows predate it — the same predicate for both, so a bare-unit
// address misses once and is then stamped.
function addressMayNameUnit(address) {
  const target = typedDwellingUnit(address);
  if (!target) return false;
  return Boolean(target.unit) || BARE_TRAILING_UNIT_RE.test(target.line);
}

// A typed dwelling unit against the aggregate's own unit rows. Resolves
// ONLY on a unique exact match — same "NUMBER STREET", same normalized unit
// id, the building agreeing when both sides name one, and a row that is
// positively ONE dwelling with its own living area (the unit's own folio,
// never a whole-building figure). Anchored to the TYPED address: a snapped
// canonical number could name a neighbor building's unit, so the canonical
// form is read only when nothing was typed.
//   { status: 'resolved', row }            exactly one attested row
//   { status: 'multiple_unit_matches', candidates }  repeated unit numbers
//   { status: 'unit_not_matched' }          no row, or the row isn't one
//                                           dwelling with its own area
//   null                                   not a dwelling-unit lookup on
//                                          this association (drop as before)
function aggregateUnitDesignatorMatch(parcel, searchAddress, typedAddress) {
  const entries = Array.isArray(parcel?.unitDesignatorRows) ? parcel.unitDesignatorRows : [];
  if (parcel?.aggregated !== true || !entries.length) return null;
  const target = typedDwellingUnit(String(typedAddress || '').trim() ? typedAddress : searchAddress);
  if (!target) return null;
  const lineOf = (entry) => stripUnitDesignators(normalizeCountyStreetLine(entry.line));
  let { line, unit } = target;
  if (!unit) {
    // Bare trailing unit number: the typed line is a county line plus one
    // number token.
    const base = entries.map(lineOf).find((norm) => line.startsWith(`${norm} `)
      && /^[A-Z0-9-]+$/.test(line.slice(norm.length + 1)));
    if (!base) return null;
    unit = normalizeUnitId(line.slice(base.length + 1));
    line = base;
  }
  if (!unit || !entries.some((entry) => lineOf(entry) === line)) return null;
  const candidates = entries.filter((entry) => lineOf(entry) === line
    && entry.unit === unit
    && (!target.building || !entry.building || entry.building === target.building));
  if (candidates.length > 1) return { status: 'multiple_unit_matches', candidates: candidates.length };
  const row = candidates[0]?.row;
  // Positively ONE dwelling (the soleUnitRows bar): a missing unit count is
  // not evidence the row is a single unit.
  if (!row || !row.parcelId || !(Number(row.livingAreaSqft) > 0) || row.residentialUnits !== 1) {
    return { status: 'unit_not_matched' };
  }
  return { status: 'resolved', row };
}

// The unit parcel for a 'unit' verdict — anchored to the typed number the
// same way the verdict was, so a snapped canonical number can't pick a
// neighbor's row.
function resolveAggregateUnitParcel(parcel, searchAddress, typedAddress) {
  const anchored = leadingHouseNumber(typedAddress) ? typedAddress : searchAddress;
  return unitParcelFromAggregate(parcel, leadingHouseNumber(anchored));
}

// Positive confirmation — both sides expose a single clean leading house
// number AND they agree, AND the full street identities agree (unit
// designators peeled; suffix and any post-direction KEPT — "4506 45th St W"
// and "4506 45th Ave W" / "4506 45th St E" are different streets, and an
// interpolated point landing on the wrong one would pass a name-only check).
// normalizeCountyStreetLine canonicalizes abbreviation variance (Lp→LOOP,
// Avenue→AVE, East→E) on BOTH sides first, so formatting differences never
// fail the comparison — only a genuinely different street does. Stricter
// than !situsHouseNumberMismatch (which is also true when either number is
// missing): interpolated-geocode parcel matches require this, so a vacant
// developer lot with a blank situs can never ride an interpolated point
// into the record.
// The house number is anchored to the ORIGINALLY TYPED address when one is
// supplied (same rule as the audit and the AI URL guard): a non-partial
// interpolated geocode can still have SNAPPED a nonexistent typed number to
// a real neighbor, and searchAddress would then carry the neighbor's own
// number — confirming exactly the wrong parcel. The STREET comparison stays
// on searchAddress, whose geocoder-corrected spelling is what matches the
// roll.
function situsHouseNumberExactMatch(searchAddress, situsAddress, typedAddress = searchAddress) {
  const searchNumber = leadingHouseNumber(searchAddress);
  const situsNumber = leadingHouseNumber(situsAddress);
  if (!searchNumber || !situsNumber || searchNumber !== situsNumber) return false;
  const typedNumber = leadingHouseNumber(typedAddress);
  if (!typedNumber || typedNumber !== situsNumber) return false;
  // Bare "#110" markers lose their '#' in normalization and the leftover
  // trailing number defeats stripUnitDesignators — pre-strip them from the
  // raw string like the audit does, or a unit-suffixed typed address fails
  // the street comparison against its own parcel.
  const streetOf = (value) => stripUnitDesignators(normalizeCountyStreetLine(
    String(value || '').replace(/#\s*[A-Za-z0-9-]+/g, ' '),
  )).replace(/^\d+\s+/, '').trim();
  const searchStreet = streetOf(searchAddress);
  const situsStreet = streetOf(situsAddress);
  return Boolean(searchStreet && situsStreet && searchStreet === situsStreet);
}

// Listing/detail pages embed the property's house number as the first token
// of a path segment ("/14375-Skipping-Stone-Loop_Parrish_FL_34219",
// "/fl/parrish/14344-skipping-stone-loop/pid_..."). Extract it so AI
// web-search records can be checked against the typed address; null when no
// segment carries a clean number+street-word shape (builder floorplans,
// county parcel pages, numeric listing ids) — no signal, never a mismatch.
// The address-shaped path segment of a listing URL, or null. A segment
// counts when it starts with a number, a separator, then a street token: a
// word ("Skipping") or an ordinal ("45th"). The ordinal branch keeps
// "4506-45th-Street-W" from being skipped; the token requirement keeps
// pure-numeric id segments (an 8-10 digit zpid also exceeds the 6-digit
// house-number cap) from masquerading as a house number.
function addressSlugSegment(url) {
  if (!url || typeof url !== 'string') return null;
  let path;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  for (const segment of path.split('/')) {
    if (/^(\d{1,6})[-_](?=[A-Za-z]|\d{1,4}(?:ST|ND|RD|TH)\b)/i.test(segment)) return segment;
  }
  return null;
}

function houseNumberFromSourceUrl(url) {
  const segment = addressSlugSegment(url);
  return segment ? /^(\d{1,6})/.exec(segment)[1] : null;
}

// Full normalized "NUMBER STREET" identity from a listing slug. Separators
// become spaces and the whole segment runs through normalizeCountyStreetLine
// + stripUnitDesignators, which also peels the trailing city/state/zip
// tokens listing slugs carry ("14375-Skipping-Stone-Loop_Parrish_FL_34219"
// → "14375 SKIPPING STONE LOOP") and canonicalizes suffix variance the same
// way the typed side is normalized.
function slugAddressLine(url) {
  const segment = addressSlugSegment(url);
  if (!segment) return null;
  return stripUnitDesignators(normalizeCountyStreetLine(segment.replace(/[-_]+/g, ' '))) || null;
}

// Hosts whose detail URLs embed the PROPERTY's address as the slug — the
// only URLs where a leading number is a house number. EXACT host matching
// (domain or subdomain), never substring: classifyPropertySource's
// `includes` check reads "marondahomes.com" as homes.com, and a builder's
// plan-number slug ("/1820-magnolia-plan") must not read as a wrong house
// and torpedo valid new-construction evidence (codex P2).
const LISTING_SLUG_HOSTS = [
  'zillow.com', 'redfin.com', 'homes.com', 'realtor.com', 'trulia.com', 'compass.com',
  'coldwellbankerhomes.com', 'coldwellbanker.com', 'movoto.com',
  'apartments.com', 'era.com', 'liveinswflorida.com', 'villageshomefinder.com', 'bradentonhomelocator.com',
  // Commercial listing sites also slug the address ("/Listing/2216-51st-Ave-E-
  // Palmetto-FL/…") — live miss: a lead at 2215 was sourced from the 2216
  // listing across the street and nothing flagged it.
  'loopnet.com', 'crexi.com', 'commercialcafe.com',
];

function isListingSlugHost(url) {
  if (!url || typeof url !== 'string') return false;
  let host;
  try {
    host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return false;
  }
  return LISTING_SLUG_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

// The situs guard's twin for the AI web-search path. The prompt forbids
// borrowing facts from a nearby home, but nothing enforced it — a trio
// provider citing the NEIGHBOR's listing (live miss: realtor.com/14375-…
// accepted as evidence for 14384, its lot size trusted at listing weight)
// passed straight through the merge. Positive-only, like the situs guard:
// fires only when the typed address and the source URL both expose a clean
// house number and they differ. Compared against the ORIGINALLY TYPED
// address, never the canonical searchAddress — Google can snap a
// nonexistent house number to the nearest real premise (same rule as the
// house-number audit), and the snapped searchAddress would then carry the
// neighbor's own number and bless the neighbor's listing.
function aiRecordHouseNumberMismatch(record, typedAddress) {
  if (!record) return false;
  const typedNumber = leadingHouseNumber(typedAddress);
  if (!typedNumber) return false;
  // Same bare-'#' pre-strip as the audit, so a typed unit can't ride into
  // the street identity.
  const typedLine = stripUnitDesignators(
    normalizeCountyStreetLine(String(typedAddress).replace(/#\s*[A-Za-z0-9-]+/g, ' ')),
  );
  // EVERY citation is checked, not just the primary URL — a provider can
  // parse facts out of a neighbor listing while citing a generic page first
  // (codex P2). Rules:
  //   confirm  = a citation's FULL slug identity (number + street) matches
  //              the typed address — a same-number listing on a DIFFERENT
  //              street never confirms (codex P2);
  //   drop     = no confirmation and some address slug carries a different
  //              house number;
  //   same number / different street = no signal either way, and it cannot
  //              mask a disagreeing citation elsewhere in the record.
  const urls = [...new Set([
    ...(Array.isArray(record._aiSources) ? record._aiSources.map((s) => s?.url) : []),
    record._aiSourceUrl,
  ].filter(Boolean))];
  // An unrelated county/builder URL does not establish property identity.
  // Only a citation matching the requested street can outweigh a neighbor
  // citation. Direct county records are resolved outside this AI filter.
  let confirmed = false;
  let sawDisagreement = false;
  for (const url of urls) {
    if (!isListingSlugHost(url)) continue;
    const slugLine = slugAddressLine(url);
    const slugNumber = slugLine ? leadingHouseNumber(slugLine) : null;
    if (!slugNumber) continue;
    if (slugNumber !== typedNumber) {
      sawDisagreement = true;
    } else if (slugLine === typedLine) {
      confirmed = true;
    }
  }
  if (confirmed) return false;
  return sawDisagreement;
}

// The guards applied to a point-in-parcel GIS hit before the parcel is allowed
// to key the by-parcel county record. Pulled out of lookupPropertyFromAITrio
// unchanged so the address-match replay harness
// (scripts/property-lookup-replay.js) runs the SAME decisions the live lookup
// does — a harness that copied them would stop measuring the code once a later
// PR edits a guard. Pure apart from log lines and the optional diag.unitFolio
// out-param; no network. Returns the surviving parcel (possibly a unit parcel
// resolved out of an aggregate), the park marker when one survives, and
// dropReason (null when the parcel was kept or there was none to judge).
function applyGisParcelGuards(inputParcel, { searchAddress, address, gisPrecision, diag = null, point = null }) {
  let parcel = inputParcel;
  let parkParcelSignal = null;
  let parentParcel = null;
  let dropReason = null;
  if (parcel && isMobileHomeParkParcel(parcel)) {
    // Land-lease mobile-home park master parcel: the polygon genuinely
    // contains the rooftop, but every parcel-level dimension (and the
    // commercial-band DOR 28 code) describes the PARK, not the home.
    // Checked BEFORE the situs guards — a blank park situs fails the
    // mismatch guard open, and a home at the park's own situs line would
    // pass it outright; both must still drop the parcel. Only the marker
    // survives, so the panel explains the missing dimensions instead of
    // "not found on the roll". An interpolated point is a guess along the
    // street — it proves the neighborhood, not the parcel (same rule as
    // the interpolated positive-situs guard), so it drops the parcel
    // WITHOUT keeping the marker: a false HIGH park flag on a non-park
    // neighbor is worse than a plain miss.
    if (gisPrecision !== 'interpolated') {
      parkParcelSignal = mobileHomeParkSignalFromParcel(parcel);
    }
    logger.warn('[county-property] GIS parcel is a mobile-home-park master parcel — dropping parcel-level facts', {
      markerKept: Boolean(parkParcelSignal),
    });
    parcel = null;
    dropReason = 'mobile_home_park';
  } else if (parcel && parcel.aggregated === true) {
    const verdict = aggregateSitusVerdict(parcel, searchAddress, gisPrecision, address);
    const unitMatch = verdict === 'drop' && condoUnitFolioEnabled()
      ? aggregateUnitDesignatorMatch(parcel, searchAddress, address)
      : null;
    if (unitMatch) {
      // A typed Apt/Unit in a stacked condo building: the unit's OWN roll
      // row, when exactly one matches, replaces both the association sums
      // and the address-search guess (unit-scope ruling #8). Anything
      // short of a unique attested match degrades to the address search as
      // before — never the building's figures for one unit — and the
      // outcome rides diag so the route can flag an ambiguous match.
      if (diag) diag.unitFolio = { status: unitMatch.status, candidates: unitMatch.candidates };
      logger.info('[county-property] association aggregate unit designator match', {
        status: unitMatch.status,
        candidates: unitMatch.candidates ?? null,
        associationUnits: parcel.residentialUnits ?? null,
      });
      parcel = unitMatch.status === 'resolved' ? unitParcelFromAggregateRow(parcel, unitMatch.row) : null;
      if (!parcel) dropReason = `aggregate_unit_${unitMatch.status}`;
    } else if (verdict === 'drop') {
      logger.warn('[county-property] association aggregate lacks a confirming building number for the typed address — degrading to address search');
      parcel = null;
      dropReason = 'aggregate_situs_drop';
    } else if (verdict === 'unit') {
      // The typed number is ONE home in a stacked association (own street
      // number, shared polygon): resolve its own unit row — by-parcel PAO
      // detail, a residential cadastral record, no association land — and
      // keep the association totals as context. A missing row (defensive)
      // degrades to the address search rather than pricing the HOA.
      const unitParcel = resolveAggregateUnitParcel(parcel, searchAddress, address);
      logger.info('[county-property] association aggregate resolved to the typed house number\'s own unit parcel', {
        resolved: Boolean(unitParcel),
        associationUnits: parcel.residentialUnits ?? null,
      });
      parcel = unitParcel;
      if (!parcel) dropReason = 'aggregate_unit_row_missing';
    }
  } else if (parcel && situsHouseNumberMismatch(searchAddress, parcel.situsAddress)) {
    // The rooftop point landed inside a parcel whose situs is a different
    // building (multi-building complex master parcel). Drop the GIS match
    // entirely — by-parcel detail, the cadastral record, and parcel meta
    // would all describe the wrong building — and let the typed-address
    // search below decide. No address values in the log (PII rule).
    logger.warn('[county-property] GIS parcel situs house number disagrees with typed address — degrading to address search');
    // The parcel's facts are dropped; which commercial parcel the point
    // sits in may still be kept as context (parentParcelContext).
    parentParcel = parentParcelContext(parcel, { address, gisPrecision, point });
    parcel = null;
    dropReason = 'situs_house_number_mismatch';
  } else if (parcel && isCommonAreaParcel(parcel) && leadingHouseNumber(address)
      && !situsHouseNumberExactMatch(searchAddress, parcel.situsAddress, address)) {
    // A numbered address on association common land: the mismatch guard above
    // fails open on the tract's blank or road-only situs, so the parcel is
    // kept only when its situs POSITIVELY confirms the typed number and
    // street (a clubhouse sited at its own address). Otherwise the typed
    // address search decides — the home's own roll row, not the association's
    // land. An address typed without a number (the association itself) keeps
    // the parcel.
    logger.warn('[county-property] GIS parcel is association common area without a confirming situs — degrading to address search');
    parcel = null;
    dropReason = 'common_area_unconfirmed';
  } else if (parcel && gisPrecision === 'interpolated'
      && !situsHouseNumberExactMatch(searchAddress, parcel.situsAddress, address)) {
    // An interpolated point is a guess along the street — keep the parcel
    // only when its situs POSITIVELY confirms the typed house number. A
    // blank/range situs (vacant developer lot, master parcel) proves
    // nothing about which lot the guess landed on.
    logger.warn('[county-property] interpolated-geocode GIS parcel lacks a confirming situs house number — degrading to address search');
    parcel = null;
    dropReason = 'interpolated_unconfirmed';
  }
  return { parcel, parkParcelSignal, dropReason, parentParcel };
}

// Optional `diag` out-param: when supplied, the trio records which AI legs
// LOOK timed out — each leg consumes its own timeout internally and
// resolves null, so a null that took (about) the leg's full configured
// timeout is the only externally observable signal. Purely observational
// (feeds the property_lookups attempt-status segmentation); never alters
// the returned record.
async function lookupPropertyFromAITrio(address, geoContext = null, diag = null, options = {}) {
  // County street-string matching and AI search prompts both get the
  // geocoder's canonical address (typo/postal-city fixes); falls back to the
  // typed address on geocode miss or partial match.
  const searchAddress = canonicalLookupAddress(address, geoContext);
  const countyTimeoutMs = countyPropertyTimeoutMs();
  const t0 = Date.now();
  // Interactive estimating gives each county retrieval its own attempt.
  // A slow GIS request must not consume the address-search fallback window.
  const remainingCountyMs = () => options.prioritizeAccuracy ? countyTimeoutMs : remainingCountyLookupMs(t0, countyTimeoutMs);

  // GIS parcel match: rooftop point → parcel polygon + FDOR roll facts. Runs
  // inside the shared county budget with its own (shorter) timeout; every
  // failure mode degrades to the address-search path below.
  let parcel = null;
  let parkParcelSignal = null;
  let parentParcel = null;
  const gisPrecision = parcelGisPrecision(geoContext);
  // Diag helper shared by county and AI legs (see the function comment):
  // a null result after ~the leg's whole configured timeout is the only
  // externally observable timeout signal — every leg consumes its own
  // timeout errors internally (codex r4 P2: county GIS/PAO outages were
  // invisible to the provider_timeout segment).
  const diagTimedLeg = (name, timeoutMs, promise) => {
    const legT0 = Date.now();
    return promise.then((value) => {
      if (diag && value === null && Number(timeoutMs) > 0 && Date.now() - legT0 >= Number(timeoutMs) - 250) {
        (diag.providerTimeouts = diag.providerTimeouts || []).push(name);
      }
      return value;
    });
  };
  // No usable geocode point: the check cannot apply to this address at all,
  // which is a definitive outcome too.
  if (diag && !gisPrecision) diag.parentParcelCheckRan = true;
  if (gisPrecision) {
    const gisTimeoutMs = Math.min(parcelGisTimeoutMs(), remainingCountyMs());
    // County roll layer first: fresher than the annual FDOR statewide roll (new
    // plats appear sooner) and it carries the land-use description that splits
    // paired villas / condos from detached homes. FDOR statewide is the
    // fallback, within whatever county budget remains.
    // Whether the point lookup gave a definitive answer (a parcel, or a clean
    // "none here"). A leg that threw, ran out its timeout, or was skipped for
    // budget is NOT an answer — the parent-parcel check did not run, and the
    // cached row must stay re-checkable (property-lookup-v2.js).
    let pointLookupFailed = false;
    const pointLeg = (timeoutMs, promise) => {
      const legT0 = Date.now();
      return promise
        .catch(() => { pointLookupFailed = true; return null; })
        .then((value) => {
          if (value === null && Number(timeoutMs) > 0 && Date.now() - legT0 >= Number(timeoutMs) - 250) pointLookupFailed = true;
          return value;
        });
    };
    // The county layer reports its own swallowed query errors here.
    const pointDiag = { errors: [] };
    parcel = await diagTimedLeg('county_gis', gisTimeoutMs, pointLeg(gisTimeoutMs, lookupCountyParcelByPoint(geoContext.lat, geoContext.lng, {
      county: geoContext.county,
      timeoutMs: gisTimeoutMs,
      diag: pointDiag,
    })));
    // A query error, or the county layer switched off: skipped, not a clean
    // "no parcel" (re-enabling it must be able to retry this address).
    if (pointDiag.errors.length || countyParcelLayerDisabled()) pointLookupFailed = true;
    // The county roll answered for this point (condo unit folio: only then is
    // "no stacked building here" a definitive, cacheable outcome — a failed or
    // timed-out leg also reads null and must stay retryable).
    if (diag && parcel) diag.countyGisAnswered = true;
    if (!parcel) {
      const fdorTimeoutMs = Math.min(parcelGisTimeoutMs(), remainingCountyMs());
      if (fdorTimeoutMs >= COUNTY_LOOKUP_MIN_REMAINING_MS) {
        // A county-layer failure stays a failure unless the statewide layer
        // actually finds the parcel (checked below).
        parcel = await diagTimedLeg('fdor_gis', fdorTimeoutMs, pointLeg(fdorTimeoutMs, lookupParcelByPoint(geoContext.lat, geoContext.lng, {
          timeoutMs: fdorTimeoutMs,
          // The statewide layer swallows its own errors by default; here a
          // failed query must read as a failure, not as "no parcel".
          rethrowErrors: true,
        })));
      } else {
        pointLookupFailed = true;
      }
      // The statewide layer switched off (PARCEL_GIS_DISABLED) returns null
      // without asking anyone: skipped, not a clean "no parcel".
      if (!parcel && statewideParcelLayerDisabled()) pointLookupFailed = true;
    }
    // A parcel in hand was examined, whichever layer found it: a county-layer
    // failure the statewide layer recovered from is a completed check.
    if (parcel) pointLookupFailed = false;
    const point = { lat: geoContext.lat, lng: geoContext.lng };
    // The county layer can hand back the nearest parcel when none contains
    // the point. The existing guards judge it as before; for the parent
    // parcel it is not the parcel the point sits in.
    const countyParcelMissesPoint = Boolean(parcel) && Array.isArray(parcel.polygon)
      && !pointInsideParcelPolygon(parcel.polygon, point.lng, point.lat);
    const guarded = applyGisParcelGuards(parcel, {
      searchAddress, address, gisPrecision, diag, point,
    });
    parcel = guarded.parcel;
    parkParcelSignal = guarded.parkParcelSignal;
    parentParcel = guarded.parentParcel;
    // That nearest-parcel case, dropped by the situs guard: the statewide
    // layer is asked which parcel DOES contain the point, for the parent
    // context only (the facts stay dropped either way).
    if (options.retainParentParcel === true && parentParcelEnabled() && gisPrecision === 'rooftop'
      && countyParcelMissesPoint && guarded.dropReason === 'situs_house_number_mismatch' && !parentParcel) {
      const parentTimeoutMs = Math.min(parcelGisTimeoutMs(), remainingCountyMs());
      if (parentTimeoutMs >= COUNTY_LOOKUP_MIN_REMAINING_MS && !statewideParcelLayerDisabled()) {
        const statewide = await pointLeg(parentTimeoutMs, lookupParcelByPoint(point.lat, point.lng, { timeoutMs: parentTimeoutMs, rethrowErrors: true }));
        if (statewide && situsHouseNumberMismatch(searchAddress, statewide.situsAddress)) {
          parentParcel = parentParcelContext(statewide, { address, gisPrecision, point });
        }
      } else {
        pointLookupFailed = true;
      }
    }
    if (diag) diag.parentParcelCheckRan = !pointLookupFailed;
  }

  // County record: keyed by parcel ID when GIS matched, else (or on a
  // by-parcel miss) the existing address search.
  let countyRecord = null;
  if (parcel?.paoParcelId) {
    // Cap the by-parcel attempt at half the county budget AND reserve a
    // minimum fallback window out of what actually remains (a slow GIS hit
    // already consumed budget): a stale parcel or stalled PAO detail fetch
    // must leave the typed-address fallback below enough time to run.
    const remainingMs = remainingCountyMs();
    const byParcelTimeoutMs = options.prioritizeAccuracy ? countyTimeoutMs : Math.min(
      Math.ceil(countyTimeoutMs / 2),
      remainingMs - COUNTY_LOOKUP_MIN_REMAINING_MS,
    );
    if (byParcelTimeoutMs >= COUNTY_LOOKUP_MIN_REMAINING_MS) {
      countyRecord = await diagTimedLeg('county_pao_parcel', byParcelTimeoutMs,
        lookupPropertyFromCountyByParcel(parcel, searchAddress, {
          timeoutMs: byParcelTimeoutMs,
          geoContext,
        }).catch(() => null));
    }
  }
  if (!countyRecord) {
    const remainingMs = remainingCountyMs();
    if (remainingMs >= COUNTY_LOOKUP_MIN_REMAINING_MS) {
      countyRecord = await diagTimedLeg('county_pao_address', remainingMs,
        lookupPropertyFromCountyRecords(searchAddress, {
          timeoutMs: remainingMs,
          geoContext,
        }).catch((err) => {
          logger.warn('[county-property] lookup failed before AI fallback', {
            error: summarizeProviderError(err),
          });
          return null;
        }));
    }
  }

  const cadastralRecord = parcel ? buildCadastralRecord(parcel, searchAddress) : null;

  const countyRecords = [countyRecord, cadastralRecord].filter(Boolean);
  const countyMerged = countyRecords.length ? mergePropertyRecords(countyRecords, searchAddress) : null;
  if (hasCountyPricingCore(countyMerged)) {
    const merged = countyMerged;
    preserveCountyGisLandUse(merged, cadastralRecord);
    preserveCountyGisImpervious(merged, cadastralRecord);
    preserveMultiSitusParcelSignal(merged, countyRecord);
    return attachParcelMeta(applyCountyGisTypeOverride(merged, cadastralRecord), parcel);
  }

  // The parent parcel's building list runs beside the AI legs (they take
  // far longer), so it adds no wait. Only for a caller keeping the context.
  const parentBuildingsPending = parentParcel && options.retainParentParcel === true
    ? parentParcelBuildings(parentParcel)
    : null;

  // Same diag wrapper as the county legs above: a leg resolving null after
  // ~its full configured timeout is a suspected provider timeout.
  const aiLegTimeoutMs = {
    claude: positiveInt(process.env.AI_PROPERTY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    openai: positiveInt(process.env.AI_PROPERTY_TIMEOUT_MS, 60000),
    gemini: positiveInt(process.env.AI_PROPERTY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
  };
  const results = await Promise.allSettled([
    diagTimedLeg('claude', aiLegTimeoutMs.claude, lookupPropertyFromAI(searchAddress)),
    diagTimedLeg('openai', aiLegTimeoutMs.openai, lookupPropertyFromOpenAI(searchAddress)),
    diagTimedLeg('gemini', aiLegTimeoutMs.gemini, lookupPropertyFromGemini(searchAddress)),
  ]);
  const aiRecords = results
    .filter((r) => r.status === 'fulfilled' && r.value)
    .map((r) => r.value)
    .filter((record) => {
      // Typed `address`, NOT searchAddress: the canonical form can carry a
      // geocoder-snapped neighbor number (see aiRecordHouseNumberMismatch).
      if (!aiRecordHouseNumberMismatch(record, address)) return true;
      // The provider cited a page for a DIFFERENT house number (usually the
      // nearest listed neighbor when the exact address has no listing) —
      // every fact on it describes the wrong property. No address values in
      // the log (PII rule).
      logger.warn('[ai-property] dropping AI web record — source URL house number disagrees with typed address', {
        provider: record._provider || 'ai',
      });
      return false;
    });
  const records = [
    countyRecord,
    cadastralRecord,
    ...aiRecords,
  ].filter(Boolean);
  if (parentBuildingsPending) {
    const buildings = await parentBuildingsPending;
    if (buildings) parentParcel = { ...parentParcel, buildings };
  }

  if (!records.length) {
    // Opted-in callers only: for everyone else a lookup with no record stays
    // exactly the null it was.
    if (!parkParcelSignal && parentParcel && options.commercialSuiteSizing === true && options.retainParentParcel === true) {
      // Every fact provider failed or found nothing — the usual state of an
      // unlisted storefront, the case the parent parcel exists for. Ship a
      // facts-free record carrying only that context. Its source stays the
      // shaped default: the roll did NOT vouch for this address, so it must
      // not read as county evidence.
      const contextOnly = shapeAsPropertyRecord(
        { confidence: 'low', county: parentParcel.county || geoContext?.county || '' },
        searchAddress,
        'county_gis',
      );
      contextOnly._parentParcel = parentParcel;
      // Every provider failing is an outage or a miss, not an answer: the
      // lookup must stay retryable, so this record is never cached
      // (lookup-cache.js saveLookup).
      contextOnly._contextOnly = true;
      return contextOnly;
    }
    if (!parkParcelSignal) return null;
    // Every fact provider failed or timed out, but the GIS point positively
    // identified a park — returning null here would collapse to the generic
    // "no property record" state and lose the one thing we do know. Ship a
    // marker-only record (no facts, county-GIS provenance) so the panel
    // still explains the missing dimensions.
    const markerOnly = shapeAsPropertyRecord(
      { confidence: 'low', county: geoContext?.county || '' },
      searchAddress,
      'county_gis',
    );
    markerOnly._source = 'cadastral';
    markerOnly._raw._source = 'cadastral';
    return stampMultiSitusParcelSignal(markerOnly, parkParcelSignal);
  }
  const merged = preserveCountyGisLandUse(mergePropertyRecords(records, searchAddress), cadastralRecord);
  preserveCountyGisImpervious(merged, cadastralRecord);
  preserveMultiSitusParcelSignal(merged, countyRecord);
  // The GIS-derived park signal only lands when the roll did NOT resolve
  // the typed address at all — an address-keyed county record of ANY
  // completeness (including the county-core early return above) means the
  // roll vouched for the address on a parcel of its own, and a park flag
  // from a point that landed in a neighboring park polygon would be false
  // on that record. A slim multi-situs county record already carries its
  // own (address-confirmed) marker via the preserve above.
  if (!countyRecord) stampMultiSitusParcelSignal(merged, parkParcelSignal);
  // Same rule for the parent parcel: context only when the roll did not
  // resolve the typed address on a parcel of its own.
  // Only for a caller that asked to keep it (the property-lookup route, for
  // its shared cache row). A direct caller of this function gets the record
  // it always got.
  if (!countyRecord && parentParcel && options.retainParentParcel === true) merged._parentParcel = parentParcel;
  return attachParcelMeta(applyCountyGisTypeOverride(merged, cadastralRecord), parcel);
}

// Address-search half of each county lookup, exposed for the nightly canary:
// resolves a street address to { parcelId } WITHOUT fetching the detail
// models (the politest probe available — the by-parcel golden checks already
// exercise the detail half). This is exactly the half a real estimate-time
// lookup enters through, and the half that failed silently on 2026-08-05
// (vision-only pricing with zero flags). Dispatches through the SAME
// COUNTY_PROVIDERS registry as the full lookup (codex #3230 r3) so a new
// county can't ship with one path and no canary coverage. Unknown county →
// null, like the per-county gates.
async function searchCountyParcelByAddress(county, address, options = {}) {
  const wanted = String(county || '').toUpperCase();
  const provider = COUNTY_PROVIDERS.find((p) => p.county === wanted);
  if (!provider) return null;
  const timeoutMs = positiveInt(options.timeoutMs || process.env.COUNTY_PROPERTY_TIMEOUT_MS, DEFAULT_COUNTY_TIMEOUT_MS);
  return provider.search(address, timeoutMs);
}

async function searchManateeParcel(address, timeoutMs, startedAt = Date.now()) {
  const candidates = manateeAddressSearchCandidates(address);
  for (const candidate of candidates) {
    const requestTimeoutMs = remainingCountyLookupMs(startedAt, timeoutMs);
    if (requestTimeoutMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;

    const searchQ = JSON.stringify([
      { name: 'Address', value: candidate },
      { name: 'RollType', value: 'REAL PROPERTY' },
    ]);
    const body = new URLSearchParams();
    body.set('SearchQ', searchQ);
    body.set('VisitorIP', '127.0.0.1');

    const data = await fetchManateePaoJson(MANATEE_PAO_SEARCH_URL, requestTimeoutMs, {
      method: 'POST',
      body,
    });
    const match = pickManateeSearchResult(data, address);
    if (match) return match;
  }
  return null;
}

function remainingCountyLookupMs(startedAt, timeoutMs) {
  return Math.max(0, timeoutMs - (Date.now() - startedAt));
}

async function fetchManateePaoJson(url, timeoutMs, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Origin: MANATEE_PAO_BASE,
        Referer: `${MANATEE_PAO_BASE}/search/`,
        'X-Requested-With': 'XMLHttpRequest',
        'User-Agent': COUNTY_LOOKUP_UA,
        ...(init.headers || {}),
      },
    });
    if (!resp.ok) throw new Error(`Manatee PAO ${resp.status}`);
    return resp.json();
  } finally {
    clearTimeout(timer);
  }
}

// opts.searchOnly (canary): return the validated search match as soon as it
// carries a parcelId, WITHOUT the follow-up detail-page request — the canary
// advertises a search-half-only probe, and the detail fetch would both
// double county traffic and misclassify a detail timeout as an
// address-search failure (codex #3230 P2). Production lookups keep the
// detail leg: fetchSarasotaParcelDetails consumes the html it returns.
async function searchSarasotaParcel(address, timeoutMs, startedAt = Date.now(), opts = {}) {
  const candidates = countyAddressSearchCandidates(address);
  for (const candidate of candidates) {
    const requestTimeoutMs = remainingCountyLookupMs(startedAt, timeoutMs);
    if (requestTimeoutMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;

    const body = new URLSearchParams();
    body.set('AddressKeywords', candidate);
    body.set('OwnerKeywords', '');
    body.set('Strap', '');
    body.set('Subdivision', '');

    const response = await fetchCountyText(SARASOTA_PAO_SEARCH_URL, requestTimeoutMs, {
      method: 'POST',
      body,
      headers: {
        Origin: SARASOTA_PAO_BASE,
        Referer: `${SARASOTA_PAO_BASE}/propertysearch/`,
      },
    });
    const match = pickSarasotaSearchResult(response.text, address, response.url);
    if (!match?.parcelId) continue;
    if (opts.searchOnly) return match;

    let detailHtml = response.text;
    if (!/Property Record Information/i.test(detailHtml)) {
      const detailTimeoutMs = remainingCountyLookupMs(startedAt, timeoutMs);
      if (detailTimeoutMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;
      detailHtml = (await fetchCountyText(sarasotaDetailUrl(match.parcelId), detailTimeoutMs, {
        headers: { Referer: `${SARASOTA_PAO_BASE}/propertysearch/` },
      })).text;
    }
    const detailMatch = pickSarasotaSearchResult(detailHtml, address, sarasotaDetailUrl(match.parcelId));
    if (detailMatch?.parcelId) {
      return {
        ...detailMatch,
        detailUrl: sarasotaDetailUrl(detailMatch.parcelId),
        html: detailHtml,
      };
    }
  }
  return null;
}

async function fetchSarasotaPrimaryBuildingDetail(detailHtml, timeoutMs, startedAt = Date.now()) {
  const link = pickSarasotaPrimaryBuildingLink(detailHtml);
  if (!link?.href) return null;

  const requestTimeoutMs = remainingCountyLookupMs(startedAt, timeoutMs);
  if (requestTimeoutMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;

  const response = await fetchCountyText(resolveCountyUrl(SARASOTA_PAO_BASE, link.href), requestTimeoutMs, {
    headers: {
      Referer: `${SARASOTA_PAO_BASE}/propertysearch/`,
    },
  });
  return response.text;
}

async function searchCharlotteParcel(address, timeoutMs, startedAt = Date.now()) {
  const candidates = countyAddressSearchCandidates(address);
  for (const candidate of candidates) {
    const requestTimeoutMs = remainingCountyLookupMs(startedAt, timeoutMs);
    if (requestTimeoutMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;

    const data = await fetchCharlotteAddressCandidates(candidate, requestTimeoutMs);
    const match = pickCharlotteAddressResult(data, address);
    if (match) return match;
  }
  return null;
}

async function fetchCharlotteAddressCandidates(candidate, timeoutMs) {
  const params = new URLSearchParams();
  params.set('f', 'json');
  params.set('where', `STANDARD = '${escapeArcgisSqlLiteral(candidate)}'`);
  params.set('outFields', 'NUMBER,STREET,STANDARD,ZIPCODE,POSTOFFICE,ACCOUNT,ACTIVE');
  params.set('returnGeometry', 'false');
  const data = await fetchCountyJson(`${CHARLOTTE_GIS_ADDRESS_URL}?${params.toString()}`, timeoutMs, {
    headers: {
      Referer: 'https://agis.charlottecountyfl.gov/ccgis/',
    },
  });
  const gisErr = arcgisErrorMessage(data);
  if (gisErr) throw new Error(`Charlotte address GIS error: ${gisErr}`);
  return data;
}

async function fetchCharlotteOwnership(parcelId, timeoutMs) {
  const params = new URLSearchParams();
  params.set('f', 'json');
  params.set('where', `ACCOUNT = '${escapeArcgisSqlLiteral(parcelId)}'`);
  params.set('outFields', [
    'ACCOUNT',
    'landuse',
    'description',
    'usecode',
    'propertyaddress',
    'city',
    'zipcode',
    'FullPropertyAddress',
    'SHAPE_Area',
    'AccountLink',
  ].join(','));
  params.set('returnGeometry', 'true');
  const data = await fetchCountyJson(`${CHARLOTTE_GIS_OWNERSHIP_URL}?${params.toString()}`, timeoutMs, {
    headers: {
      Referer: 'https://agis.charlottecountyfl.gov/ccgis/',
    },
  });
  const gisErr = arcgisErrorMessage(data);
  if (gisErr) throw new Error(`Charlotte ownership GIS error: ${gisErr}`);
  return data?.features?.[0] || null;
}

async function searchHillsboroughParcel(address, timeoutMs, startedAt = Date.now()) {
  const candidates = countyAddressSearchCandidates(address);
  for (const candidate of candidates) {
    const requestTimeoutMs = remainingCountyLookupMs(startedAt, timeoutMs);
    if (requestTimeoutMs < COUNTY_LOOKUP_MIN_REMAINING_MS) return null;

    const params = new URLSearchParams();
    params.set('address', candidate);
    const data = await fetchCountyJson(`${HILLSBOROUGH_PAO_SEARCH_URL}?${params.toString()}`, requestTimeoutMs, {
      headers: { Referer: `${HILLSBOROUGH_PAO_BASE}/propertysearch/` },
    });
    const match = pickHillsboroughAddressResult(data, address);
    if (match) return match;
  }
  return null;
}

// County-lookup UA. Self-identifying bot UA by default; COUNTY_LOOKUP_UA is a
// no-deploy lever for when a county WAF starts tarpitting requests from
// datacenter IPs (sc-pa.com has hung every nightly canary request for 17
// nights while the same URL + UA answers in <1s from residential — the
// canary's browser-UA probe distinguishes UA-scoring from IP-only blocking).
const COUNTY_LOOKUP_UA = process.env.COUNTY_LOOKUP_UA
  || 'Mozilla/5.0 (compatible; WavesPropertyLookup/1.0)';

async function fetchCountyText(url, timeoutMs, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        'User-Agent': COUNTY_LOOKUP_UA,
        ...(init.headers || {}),
      },
    });
    if (!resp.ok) throw new Error(`County lookup HTTP ${resp.status}`);
    return {
      text: await resp.text(),
      url: resp.url || url,
    };
  } finally {
    clearTimeout(timer);
  }
}

function arcgisErrorMessage(data) {
  if (data?.error) {
    return data.error.message || (data.error.code != null ? String(data.error.code) : 'ArcGIS error');
  }
  if (data?.status === 'error') {
    const msg = Array.isArray(data.messages) ? data.messages.filter(Boolean).join('; ') : '';
    return msg || 'ArcGIS server error';
  }
  return null;
}

async function fetchCountyJson(url, timeoutMs, init = {}) {
  const response = await fetchCountyText(url, timeoutMs, init);
  return JSON.parse(response.text);
}

// Extra roll-search candidates for a numbered-route street: the bare route
// without its post-direction ("9155 SR 70" finds a roll row spelled
// "SR 70 E" or "SR 70"), then the other counties' spellings (Sarasota writes
// "STATE ROAD 72", Hillsborough "US HWY 41"). Empty for an ordinary street.
function routeSearchCandidates(street) {
  const m = /^(\d+[A-Z]?)\s+(.+)$/.exec(street);
  if (!m) return [];
  // A unit tail ("SR 72 STE 12") is peeled for parsing and re-attached to
  // each spelling, so a suite on a route still gets the other spellings.
  const label = stripUnitDesignators(m[2]);
  const route = parseCountyRouteLabel(label);
  if (!route) return [];
  const tail = m[2].startsWith(label) ? m[2].slice(label.length).trim() : '';
  // The direction is searched in BOTH positions: the canonical key keeps it
  // after the number ("5100 US 301 N"), but a roll may write it first
  // ("5100 N US HWY 301", Hillsborough). The direction-free spellings follow
  // for rolls that omit it.
  const { direction } = route;
  const bareForms = routeSpellingVariants(`${m[1]} ${route.type} ${route.number}`);
  const routes = [
    ...(direction ? routeSpellingVariants(`${m[1]} ${direction} ${route.type} ${route.number}`) : []),
    // Expanded spelling with the direction AFTER the number ("5100 US HWY
    // 301 N"): Charlotte matches candidates exactly, so this form must be
    // listed itself, not left to normalization.
    ...(direction ? bareForms.map((form) => `${form} ${direction}`) : []),
    ...bareForms,
  ];
  return tail ? [...routes.map((r) => `${r} ${tail}`), ...routes] : routes;
}

// Every spelling a parcel search should try for one street: the canonical
// key and its other spellings (routes, "Avenue C", a name-only suffix
// "W LK" → "W LAKE"), the pre-suffix-table spelling (directions + the
// historical globals only, "100 EXAMPLE LAKE E"), then the street EXACTLY
// as typed (cleaned, never canonicalized). The typed form guarantees a normalization change can
// never make a previously searchable spelling unreachable — Charlotte
// matches candidates by exact equality (pre-push audit, 10-02).
function streetSpellingCandidates(address, street) {
  const typed = stripCountyLocationSuffix(String(address || '').split(',')[0]
    .toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim());
  return [...routeSpellingVariants(street), ...routeSearchCandidates(street), terminalSuffixVariant(street), normalizeCountyStreetBase(address), typed].filter(Boolean);
}

function manateeAddressSearchCandidates(address) {
  const street = normalizeCountyStreetLine(address);
  if (!street) return [];

  const candidates = streetSpellingCandidates(address, street);
  const withoutSuffix = removeStreetSuffix(street);
  if (withoutSuffix && withoutSuffix !== street) candidates.push(withoutSuffix);

  const parts = withoutSuffix.split(/\s+/).filter(Boolean);
  if (parts.length >= 4) candidates.push(parts.slice(0, 4).join(' '));
  if (parts.length >= 3) candidates.push(parts.slice(0, 3).join(' '));

  return [...new Set(candidates.filter((candidate) => candidate.length >= 5))];
}

function countyAddressSearchCandidates(address) {
  const street = normalizeCountyStreetLine(address);
  if (!street) return [];

  const candidates = streetSpellingCandidates(address, street);
  const withoutSuffix = removeStreetSuffix(street);
  if (withoutSuffix && withoutSuffix !== street) candidates.push(withoutSuffix);

  return [...new Set(candidates.filter((candidate) => candidate.length >= 5))];
}

function shouldQueryManateePAO(address, geoContext = null) {
  if (geoOpensCountyGate(geoContext, 'MANATEE', MANATEE_ZIPS)) return true;

  const zip = extractAddressZip(address);
  if (zip && MANATEE_ZIPS.has(zip)) return true;

  const city = extractCommaCity(address);
  if (!city) return false;
  return MANATEE_CITY_NAMES.has(city);
}

function shouldQuerySarasotaPAO(address, geoContext = null) {
  if (geoOpensCountyGate(geoContext, 'SARASOTA', SARASOTA_ZIPS)) return true;

  const zip = extractAddressZip(address);
  if (zip && SARASOTA_ZIPS.has(zip)) return true;

  const city = extractCommaCity(address);
  if (!city) return false;
  return SARASOTA_CITY_NAMES.has(city);
}

function shouldQueryCharlottePAO(address, geoContext = null) {
  if (geoOpensCountyGate(geoContext, 'CHARLOTTE', CHARLOTTE_ZIPS)) return true;

  const zip = extractAddressZip(address);
  if (zip && CHARLOTTE_ZIPS.has(zip)) return true;

  const city = extractCommaCity(address);
  if (!city) return false;
  return CHARLOTTE_CITY_NAMES.has(city);
}

function shouldQueryHillsboroughPAO(address, geoContext = null) {
  if (geoOpensCountyGate(geoContext, 'HILLSBOROUGH', HILLSBOROUGH_ZIPS)) return true;

  const zip = extractAddressZip(address);
  if (zip && HILLSBOROUGH_ZIPS.has(zip)) return true;

  const city = extractCommaCity(address);
  if (!city) return false;
  return HILLSBOROUGH_CITY_NAMES.has(city);
}

function extractAddressZip(address) {
  const parts = String(address || '').split(',').map((part) => part.trim()).filter(Boolean);
  const tail = parts[parts.length - 1] || String(address || '');
  return tail.match(/\b(\d{5})(?:-\d{4})?\s*$/)?.[1] || null;
}

function extractCommaCity(address) {
  const parts = String(address || '').split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return extractInlineCountyCity(address);

  for (let index = parts.length - 1; index > 0; index -= 1) {
    if (/\bFL(?:ORIDA)?\b/i.test(parts[index]) || /\b\d{5}(?:-\d{4})?\b/.test(parts[index])) {
      return normalizeCitySegment(parts[index]) || normalizeCitySegment(parts[index - 1]);
    }
  }

  return normalizeCitySegment(parts[parts.length - 1]);
}

function normalizeCitySegment(value) {
  return normalizeCountyCityName(String(value || '')
    .replace(/\bFL(?:ORIDA)?\b.*$/i, '')
    .replace(/\s+\d{5}(?:-\d{4})?$/, ''));
}

function normalizeCountyCityName(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Street-suffix canonicalization is driven by the USPS Publication 28
// Appendix C1 table (usps-street-suffixes.js): every primary name and every
// commonly used variant maps to the USPS standard abbreviation. The twelve
// historical long forms (AVENUE, STREET, … in normalizeCountyStreetLine)
// stay GLOBAL replacements, unchanged. Every other table word canonicalizes
// ONLY at the terminal suffix position (optionally before a post-direction
// and/or a unit tail): words like GLEN, PARK, LAKE, CREEK, VIEW, RIDGE,
// HARBOR, ISLAND, MEADOWS, SPRINGS and VILLAGE are common INSIDE street names
// ("Glen Oaks Dr", "Creek View Way"), and a global replacement would corrupt
// the outbound county query key before any roll row could match (codex P2).
// Terminal canonicalization is query-safe because every candidate builder
// also emits a suffix-STRIPPED candidate, so a roll that spells the suffix
// out is still found.
//
// The key is only ever compared with itself (typed side and roll side run
// through the same normalizer), so it need not equal the roll spelling. It is
// the USPS standard abbreviation, except where noted below. Live reads
// 10-02 of the Manatee (SITUS_STREET_SUF, full roll), Sarasota (loct, full
// roll), Charlotte and Hillsborough layers: the rolls write the USPS standard
// for every common suffix (Manatee: ST AVE DR CT CIR TER PL WAY LN RD TRL
// LOOP BLVD CV RUN GLN PKWY XING PLZ, WAY/RUN/PASS/PATH/WALK/LOOP are their
// own standard), so those keys already match the roll. The words below are
// spelled OUT on the rolls and essentially never abbreviated, so the key keeps
// the spelled word (the first outbound candidate then matches the roll text):
//   CREEK  (CRK:  Charlotte 16 + Hillsborough 16 spelled, 3 abbreviated)
//   ISLAND (IS:   Charlotte 255 + Hillsborough 7 spelled, 13 abbreviated)
//   KEY    (KY:   Hillsborough 84 spelled, 0 abbreviated)
//   VISTA  (VIS:  Charlotte 21 + Hillsborough 22 spelled, 0 abbreviated)
//   HOLLOW (HOLW: Sarasota 38 + Hillsborough 2 spelled, 4 abbreviated)
// MEADOW(S): the USPS table lists MDW as the standard for MEADOW AND as a
// variant of MEADOWS (standard MDWS); Sarasota writes MDW (321 rows), so the
// whole family keys as MDW and "Meadows"/"Mdws"/"Mdw" read as one street type.
// TRACE/BEND/CROSSING/COVE keep the USPS standard (TRCE/BND/XING/CV, as
// before): Manatee writes the standard, Sarasota spells them out — the key
// is the same on both sides either way.
// TRAILER's standard (TRLR) is also a secondary-unit designator that
// stripUnitDesignators peels off the end of a street line, so rewriting a
// terminal "Trailer" to TRLR would erase the word. It is left exactly as typed.
const STREET_SUFFIX_NEVER_CANONICALIZED = new Set(['TRLR']);
// Not in the USPS table: Google abbreviates Loop as "Lp" (live miss: "SKIPPING
// STONE LP" vs the roll's "… LOOP") and writes Pointe for Point.
// "Tr" is the common hand abbreviation of Trail (live miss 10-30: a lead typed
// "… Tr" and the audit hunted a street literally named "… TR", so a house the
// Manatee roll lists as "… TRL" read "not on the county roll"). Some rolls
// write TR too (live reads 10-30): Sarasota on 7 rows of a Trail whose other
// 122 rows read TRL, Hillsborough beside the same streets' TRL rows. Sarasota
// also writes TR for one Terrace (41 rows); a typed "Ter" missed those rows
// before this alias and still does, and a typed "Tr" matches them either way.
const STREET_SUFFIX_SUPPLEMENTAL_ALIASES = { LP: 'LOOP', POINTE: 'PT', TR: 'TRL' };
// Long forms normalizeCountyStreetLine already replaces GLOBALLY.
const GLOBAL_LONG_SUFFIXES = new Set([
  'AVENUE', 'BOULEVARD', 'CIRCLE', 'COURT', 'DRIVE', 'LANE', 'PARKWAY', 'PLACE', 'ROAD', 'STREET', 'TERRACE', 'TRAIL',
]);
function canonicalStreetSuffix(standard) {
  return STREET_SUFFIX_CANON_OVERRIDES[standard] || standard;
}
const TERMINAL_ONLY_SUFFIX_ALIASES = { ...STREET_SUFFIX_SUPPLEMENTAL_ALIASES };
const CANONICAL_STREET_SUFFIX_SET = new Set(Object.values(STREET_SUFFIX_SUPPLEMENTAL_ALIASES));
for (const [variant, standard] of Object.entries(USPS_STREET_SUFFIXES)) {
  if (STREET_SUFFIX_NEVER_CANONICALIZED.has(standard)) continue;
  const canonical = canonicalStreetSuffix(standard);
  CANONICAL_STREET_SUFFIX_SET.add(canonical);
  if (variant !== canonical && !GLOBAL_LONG_SUFFIXES.has(variant)) TERMINAL_ONLY_SUFFIX_ALIASES[variant] = canonical;
}
const TERMINAL_ONLY_SUFFIX_RE = new RegExp(
  `\\b(${Object.keys(TERMINAL_ONLY_SUFFIX_ALIASES).sort((x, y) => y.length - x.length || (x < y ? -1 : 1)).join('|')})`
  + '(?=(?:\\s+(?:[NS][EW]|[NSEW]))?(?:\\s+(?:APT|APARTMENT|UNIT|STE|SUITE|BLDG|BUILDING|LOT|TRLR|RM)\\b[\\sA-Z0-9]*)?$)',
);

// Numbered-route spellings → one canonical county-search key. The typed
// address is never rewritten; only the key the county roll is searched with.
// Live miss (10-02): a plaza storefront typed "<number> FL-70" normalized to "FL 70",
// so the roll search and the house-number audit hunted for a street called
// "FL 70" and reported "street not found" while the Manatee roll lists the
// road as "SR 70 E".
// Canonical forms follow what the rolls spell (live GIS reads 10-02):
//   Manatee   SR 70 E, SR 64 E, SR 62, US 41 N, US 301 N, CR 675, CR 39
//   Charlotte SR 31
//   Sarasota  "STATE ROAD 72" (no SR spelling at all) — handled by the query
//             variants in route-spellings.js (applied to every roll query), because
//             this key must stay one string for the typed and roll sides.
//   Hillsborough "US HWY 41", "STATE ROAD 674", "SR 674"
// Rewritten ONLY when the route token sits straight after the house number
// (optionally one pre-direction): "FL"/"Hwy"/"CR" elsewhere is a floor, a
// suffix ("Kings Hwy"), or the state ("Venice FL 34285"). The number is capped
// at 4 digits so "123 FL 34285" never reads as a route.
const FL_US_HIGHWAY_NUMBERS = new Set(['1', '17', '19', '27', '41', '90', '92', '98', '192', '301', '441']);
const COUNTY_ROUTE_STREET_RE = new RegExp(
  '^(\\d+[A-Z]?)\\s+((?:(?:NORTH|SOUTH|EAST|WEST|NE|NW|SE|SW|N|S|E|W)\\s+)?)'
  + '(FL|FLORIDA|SR|STATE\\s+(?:ROAD|RD|ROUTE|RTE|HWY|HIGHWAY)|US(?:\\s+(?:HWY|HIGHWAY|ROUTE|RTE))?|U\\s+S(?:\\s+(?:HWY|HIGHWAY|ROUTE|RTE))?|CR|COUNTY\\s+(?:ROAD|RD)|HWY|HIGHWAY)'
  + '\\s*(\\d{1,4}[A-Z]?)(?=\\s|$)(.*)$',
);
function canonicalizeCountyRouteStreet(street) {
  // Spelled diagonals ("123 Northeast US Highway 41") abbreviate first —
  // the route parser reads NE/NW/SE/SW. Only a route street is rewritten;
  // any other street comes back exactly as given.
  const m = COUNTY_ROUTE_STREET_RE.exec(street.replace(/\b(NORTH|SOUTH)(EAST|WEST)\b/g, (_, ns, ew) => `${ns[0]}${ew[0]}`));
  if (!m) return street;
  const [, houseNumber, preDirection, token, routeNumber, rest] = m;
  let type;
  if (/^(?:US|U\s+S)\b/.test(token)) type = 'US';
  else if (/^(?:CR|COUNTY)\b/.test(token)) type = 'CR';
  // A bare "Hwy 41"/"Highway 301" is the US route where one exists
  // (Tamiami Trail, Dixie Hwy) and the state road otherwise ("Hwy 70").
  else if (/^(?:HWY|HIGHWAY)$/.test(token)) type = FL_US_HIGHWAY_NUMBERS.has(routeNumber) ? 'US' : 'SR';
  else type = 'SR';
  // One position for the direction, so the typed address and a roll row
  // compare equal however each placed it ("123 N US HWY 41" and
  // "123 US 41 N" are one key): a pre-direction moves after the number
  // unless a post-direction is already there.
  const pre = preDirection.trim();
  if (pre && !/^\s+(?:NORTH|SOUTH|EAST|WEST|NE|NW|SE|SW|N|S|E|W)(?=\s|$)/.test(rest)) {
    return `${houseNumber} ${type} ${routeNumber} ${pre}${rest}`;
  }
  return `${houseNumber} ${preDirection}${type} ${routeNumber}${rest}`;
}

// Directions and the long-standing global suffix rewrites, WITHOUT the
// terminal suffix-table step — the spelling this normalizer produced before
// the USPS table ("100 EXAMPLE LAKE E"). Parcel search sends it alongside
// the canonical key so a roll matched by exact equality (Charlotte) never
// loses a spelling it used to receive.
function normalizeCountyStreetBase(address) {
  const firstLine = String(address || '').split(',')[0] || '';
  const cleaned = firstLine
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Strip the trailing zip/FL/city BEFORE any token replacement — the city
  // hints are raw names, and replacing directionals or suffix words first
  // corrupts cities that contain them ("ROTONDA WEST" → "ROTONDA W",
  // "SOUTH GULF COVE" → "SOUTH GULF CV") so they never strip.
  return canonicalizeCountyRouteStreet(stripCountyLocationSuffix(cleaned))
    .replace(/\bNORTH\b/g, 'N')
    .replace(/\bSOUTH\b/g, 'S')
    .replace(/\bEAST\b/g, 'E')
    .replace(/\bWEST\b/g, 'W')
    .replace(/\bAVENUE\b/g, 'AVE')
    .replace(/\bBOULEVARD\b/g, 'BLVD')
    .replace(/\bCIRCLE\b/g, 'CIR')
    .replace(/\bCOURT\b/g, 'CT')
    .replace(/\bDRIVE\b/g, 'DR')
    .replace(/\bLANE\b/g, 'LN')
    .replace(/\bPARKWAY\b/g, 'PKWY')
    .replace(/\bPLACE\b/g, 'PL')
    .replace(/\bROAD\b/g, 'RD')
    .replace(/\bSTREET\b/g, 'ST')
    .replace(/\bTERRACE\b/g, 'TER')
    .replace(/\bTRAIL\b/g, 'TRL')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCountyStreetLine(address) {
  return normalizeCountyStreetBase(address)
    .replace(TERMINAL_ONLY_SUFFIX_RE, (token) => TERMINAL_ONLY_SUFFIX_ALIASES[token])
    .replace(/\s+/g, ' ')
    .trim();
}

function stripCountyLocationSuffix(normalizedStreet) {
  let street = String(normalizedStreet || '')
    .replace(/\s+\d{5}(?:\s+\d{4})?$/, '')
    .replace(/\s+FL(?:ORIDA)?$/, '')
    .trim();
  const city = extractTrailingCountyCity(street);
  if (city) street = street.slice(0, -city.length).trim();
  return street;
}

function extractInlineCountyCity(address) {
  let normalized = normalizeCountyCityName(String(address || '')
    .replace(/\b\d{5}(?:-\d{4})?\s*$/, '')
    .replace(/\bFL(?:ORIDA)?\s*$/i, ''));
  return extractTrailingCountyCity(normalized);
}

function extractTrailingCountyCity(normalizedText) {
  const text = String(normalizedText || '').trim();
  const cities = [...COUNTY_ADDRESS_CITY_HINTS].sort((a, b) => b.length - a.length);
  const match = cities.find((city) => text === city || text.endsWith(` ${city}`)) || null;
  if (!match || text === match) return match;
  // Directional-prefixed city aliases ("WEST BRADENTON") can swallow a
  // spelled-out POST-DIRECTION: "4506 45TH STREET WEST BRADENTON" is
  // "45th St W, Bradenton" — stripping WEST with the city loses the
  // direction and the street stops matching its own situs (codex P2).
  // When the token before the directional is a street suffix and the
  // remainder is itself a known city, strip only the remainder city and
  // leave the directional on the street line.
  const directional = /^(?:NORTH|SOUTH|EAST|WEST)\s+(.+)$/.exec(match);
  if (directional && COUNTY_ADDRESS_CITY_HINTS.has(directional[1])) {
    const beforeCity = text.slice(0, -match.length).trim();
    if (PRE_DIRECTION_STREET_SUFFIX_RE.test(beforeCity)) return directional[1];
  }
  return match;
}

// Canonical (post-normalizeCountyStreetLine) street suffixes the county
// matchers recognize. One list feeds removeStreetSuffix / extractStreetSuffix /
// extractPostSuffixDirection / AUDIT_SUFFIX_ALT so they can never drift apart
// again — the original inline copies omitted LOOP entirely, and every
// Loop-suffixed street (all of Canoe Creek) read as not-on-the-roll.
// Derived from the USPS table (plus the supplemental aliases), longest first
// so no alternation can stop on a shorter prefix of another suffix.
const COUNTY_STREET_SUFFIXES = [...CANONICAL_STREET_SUFFIX_SET]
  .sort((x, y) => y.length - x.length || (x < y ? -1 : 1))
  .join('|');
// "…ends with a street suffix", for the directional-city ambiguity only
// ("45th St West Bradenton": is WEST the street's or the city's?). This stays
// on the HISTORICAL suffix set on purpose: with every USPS word here, a name
// word that is also a suffix ("Harbor Island West Bradenton") would hand the
// city's WEST to the street and the real "100 HARBOR ISLAND" would never be
// searched (codex #5661 r3). Runs BEFORE the suffix replacements, so the
// spelled-out forms are listed.
const PRE_DIRECTION_STREET_SUFFIX_RE = new RegExp(
  '\\b(?:AVE|BLVD|BND|CIR|CT|CV|DR|GLN|HWY|LN|LOOP|PASS|PATH|PKWY|PL|PLZ|PT|RD|RUN|SQ|ST|TER|TRCE|TRL|WALK|WAY|XING'
  + '|AVENUE|BEND|BOULEVARD|CIRCLE|COURT|COVE|CROSSING|DRIVE|GLEN|HIGHWAY|LANE|PARKWAY|PLACE|PLAZA|POINT|POINTE|ROAD|SQUARE|STREET|TERRACE|TRACE|TRAIL)$',
);
// The two "digit-led token after a suffix is a unit" heuristics stay on the
// historical suffix set on purpose: a number after one of the newer USPS words
// ("… LAKE 5", "… PARK 3") is as likely part of a street name as a unit, and
// no live miss needs it.
const UNIT_HEURISTIC_SUFFIXES = 'AVE|BLVD|BND|CIR|CT|CV|DR|GLN|HWY|LN|LOOP|PASS|PATH|PKWY|PL|PLZ|PT|RD|RUN|SQ|ST|TER|TRCE|TRL|WALK|WAY|XING';
const BARE_TRAILING_UNIT_RE = new RegExp(`\\b(?:${UNIT_HEURISTIC_SUFFIXES})(?:\\s+(?:[NS][EW]|[NSEW]))?\\s+\\d[A-Z0-9-]*$`);
// One direction vocabulary for every suffix helper: the terminal canonicalizer
// accepts diagonals ("EXAMPLE LK NW"), so stripping/extraction must too.
const POST_DIRECTION_ALT = '(?:NE|NW|SE|SW|[NSEW])';
const REMOVE_SUFFIX_RE = new RegExp(`\\s+(${COUNTY_STREET_SUFFIXES})(?:\\s+${POST_DIRECTION_ALT})?$`, 'i');
const EXTRACT_SUFFIX_RE = new RegExp(`\\b(${COUNTY_STREET_SUFFIXES})(?:\\s+${POST_DIRECTION_ALT})?$`, 'i');
const POST_SUFFIX_DIRECTION_RE = new RegExp(`\\b(?:${COUNTY_STREET_SUFFIXES})\\s+(${POST_DIRECTION_ALT})\\b`, 'i');

// A line that is only a number and/or a direction once the suffix is gone
// ("100 N LK" — a street NAMED Lake) keeps its suffix: stripping it would leave
// a query as wide as "N". The wider USPS suffix set makes that shape reachable.
const BARE_DIRECTION_ONLY_RE = /^(?:\d+[A-Z]?\s*)?(?:[NSEW]{1,2})?$/;
function removeStreetSuffix(street) {
  const stripped = String(street || '')
    .replace(REMOVE_SUFFIX_RE, '')
    .trim();
  return BARE_DIRECTION_ONLY_RE.test(stripped) ? String(street || '').trim() : stripped;
}

function extractStreetSuffix(street) {
  return String(street || '').match(EXTRACT_SUFFIX_RE)?.[1]?.toUpperCase() || null;
}

function extractPostSuffixDirection(street) {
  return String(street || '').match(POST_SUFFIX_DIRECTION_RE)?.[1]?.toUpperCase() || null;
}

// ── House-number audit ──────────────────────────────────────────
// When every property provider comes back empty, distinguish "the county has
// no data" from "this house number does not exist on the county roll". The
// second usually means a typo or misheard digits (voice transcription), and
// saying WHICH nearby numbers exist turns a dead-end 0/100 panel into a
// one-glance fix (4867 Tobermory Way → street exists, nearest is 4857).

// True when the merged record carries county-roll or cadastral provenance —
// in that case the county already vouched for the address and no audit runs.
function hasCountyEvidence(rc) {
  if (!rc) return false;
  if (rc._parcel && rc._parcel.parcelId) return true;
  return ['county', 'cadastral', 'hybrid'].includes(String(rc._source || ''));
}

function escapeAuditRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Trailing unit designator + its value ("APT 4", "UNIT B", "# 12", "STE 200",
// possibly before a trailing directional) — must come off the street line
// before the roll query, or "MAIN ST APT 4" searches for a street that can't
// exist and a valid address reads as street-not-found. Suffix list mirrors
// removeStreetSuffix; designators are the USPS secondary-unit set we see in
// typed/spoken addresses.
const AUDIT_UNIT_DESIGNATOR_RE = /\s+(?:APT|APARTMENT|UNIT|STE|SUITE|BLDG|BUILDING|LOT|TRLR|RM|FL|#)\s*#?\s*[A-Z0-9-]+\s*$/i;
// A bare unit token with NO designator word: the Sarasota roll writes condo
// units as "<number> <STREET> DR 10A" and a Manatee row can end "CT E 2".
// Only a digit-led token that FOLLOWS a street suffix (optionally one
// post-direction) is a unit — "5TH ST" has its number BEFORE the suffix, and
// a numbered route ("US 41", "SR 70 E") has no suffix in front of its number.
// Suffixes that routinely precede a ROUTE number ("OLD TAMPA HWY 41",
// "SOMETHING RD 70") are left out so the route number is never peeled.
const BARE_UNIT_SUFFIXES = UNIT_HEURISTIC_SUFFIXES.split('|')
  .filter((suffix) => !['HWY', 'RD', 'TRL', 'PKWY'].includes(suffix))
  .join('|');
// A street NAME word must precede the suffix: "100 AVENUE 2" (a street
// named Avenue 2) keys "100 AVE 2" — peeling the 2 would make it match
// "100 AVENUE 1". Neither the house number nor a lone direction ("100 N
// AVE 2") counts as the name word; an ordinal ("5TH ST 10A") does.
const AUDIT_BARE_UNIT_RE = new RegExp(
  `(\\b(?!(?:N|S|E|W|NE|NW|SE|SW)\\s)(?:[A-Z][A-Z0-9'-]*|\\d+(?:ST|ND|RD|TH))\\s+(?:${BARE_UNIT_SUFFIXES})(?:\\s+(?:[NS][EW]|[NSEW]))?)\\s+\\d[A-Z0-9-]*$`,
);
// `bareUnit` is opt-in: the condo-unit folio matchers (typedDwellingUnit,
// aggregateUnitDesignatorMatch) read a bare trailing number off the line
// stripUnitDesignators returns, so their default must keep it.
function stripUnitDesignators(street, { bareUnit = false } = {}) {
  let s = String(street || '').trim();
  // Peel repeatedly — "STE 200 BLDG C" carries two designators.
  for (let i = 0; i < 3; i += 1) {
    const next = s.replace(AUDIT_UNIT_DESIGNATOR_RE, '').trim();
    if (next === s) break;
    s = next;
  }
  // A trailing VALUE-LESS designator ("MAIN ST APT" — left behind when the
  // bare-# pre-strip ate the value out of "Apt #4") is not a street token
  // either.
  s = s.replace(/\s+(?:APT|APARTMENT|UNIT|STE|SUITE|BLDG|BUILDING|LOT|TRLR|RM)$/i, '').trim();
  if (bareUnit) s = s.replace(AUDIT_BARE_UNIT_RE, '$1').trim();
  return s;
}

// Canonical numbered-route street label ("SR 70 E", "N US 41", "CR 675") →
// its parts, or null for an ordinary street. Input is post-normalization and
// post-unit-strip, without the house number.
const COUNTY_ROUTE_LABEL_RE = /^(?:(N|S|E|W|NE|NW|SE|SW)\s+)?(SR|US|CR)\s+(\d{1,4}[A-Z]?)(?:\s+(?:HWY|RD))?(?:\s+(N|S|E|W|NE|NW|SE|SW))?$/;
function parseCountyRouteLabel(streetLabel) {
  const m = COUNTY_ROUTE_LABEL_RE.exec(String(streetLabel || '').trim());
  if (!m) return null;
  // `direction` is whichever position carries it (canonical keys put it
  // after the number); every caller compares directions through it.
  return { preDirection: m[1] || null, type: m[2], number: m[3], postDirection: m[4] || null, direction: m[4] || m[1] || null };
}

// ZIP from the city/state tail of a comma-formed address — never from the
// street line, where a 5-digit house number ("12345 Main St") would read as a
// ZIP. No-comma addresses return null and the audit stays county-wide.
function extractAuditZip(address) {
  const parts = String(address || '').split(',').map((part) => part.trim());
  for (let index = parts.length - 1; index > 0; index -= 1) {
    const m = parts[index].match(/\b(\d{5})(?:-\d{4})?\b/);
    if (m) return m[1];
  }
  return null;
}

// The street suffix alternation shared by the audit's relaxed matcher —
// derived from the same canonical list as removeStreetSuffix.
const AUDIT_SUFFIX_ALT = `(?:${COUNTY_STREET_SUFFIXES})`;

// Which county rolls could vouch for this address — geocoded county first
// (mirrors lookupPropertyFromCountyRecords' ordering), then any county whose
// zip/city gate matches the raw address. Multi-county zips (Englewood) get
// both, in order.
function auditCountyCandidates(address, geoContext) {
  const counties = [];
  const geoCounty = geoContext && !geoContext.partialMatch && geoContext.state === 'FL'
    ? normalizeCountyName(geoContext.county)
    : null;
  if (geoCounty) counties.push(geoCounty);
  if (shouldQueryManateePAO(address, geoContext) && !counties.includes('Manatee')) counties.push('Manatee');
  if (shouldQuerySarasotaPAO(address, geoContext) && !counties.includes('Sarasota')) counties.push('Sarasota');
  if (shouldQueryCharlottePAO(address, geoContext) && !counties.includes('Charlotte')) counties.push('Charlotte');
  if (shouldQueryHillsboroughPAO(address, geoContext) && !counties.includes('Hillsborough')) counties.push('Hillsborough');
  return counties;
}

// Nearest existing numbers, closest first (up to 3). Same-parity numbers are
// usually the same side of the street, so ties prefer matching parity.
function nearestHouseNumbers(numbers, target, count = 3) {
  return [...numbers]
    .sort((a, b) => {
      const d = Math.abs(a - target) - Math.abs(b - target);
      if (d !== 0) return d;
      return (a % 2 === target % 2) ? -1 : 1;
    })
    .slice(0, count)
    .sort((a, b) => a - b);
}

/**
 * Check the typed house number against the county roll's situs addresses for
 * the same street. Returns null when the audit cannot run (no parseable
 * house number + street, no county candidate, GIS failure) — callers treat
 * null as "no signal", never as evidence. Shape:
 *   { county, houseNumber, streetLabel, streetExists, hasExactMatch,
 *     parcelCount, nearestNumbers }
 * When the typed address carries a ZIP, the match is scoped to it (roll rows
 * with no ZIP stay in scope). A number that exists on the street only in a
 * DIFFERENT ZIP is not an exact match — SWFL grid streets repeat across
 * cities — and the verdict carries { typedZip, numberInOtherZips } so the
 * panel can say the address likely belongs to another city.
 */
async function auditAddressHouseNumber(address, geoContext = null, options = {}) {
  try {
    // Bare "#4"-style unit markers lose their '#' in normalization (leaving a
    // phantom "MAIN ST 4" street), so peel them from the raw string first.
    const cleanedAddress = String(address || '').replace(/#\s*[A-Za-z0-9-]+/g, ' ');
    const street = normalizeCountyStreetLine(cleanedAddress); // "4867 TOBERMORY WAY"
    const m = /^(\d+)\s+(.{3,})$/.exec(street);
    if (!m) return null;
    let houseNumber = parseInt(m[1], 10);
    // The audit usually receives the geocoder's CANONICAL address (typo-fixed
    // street names make the roll findable) — but Google can also snap a
    // nonexistent house number to the nearest real premise, which would make
    // the audit validate the wrong number. The house number is therefore
    // always taken from the ORIGINALLY TYPED address when one is supplied.
    if (options.typedAddress) {
      // Read from the RAW typed text: a hyphenated lead number ("14-384 …",
      // a park-lot style Google reads as 14384) is ambiguous once
      // normalization turns the hyphen into a space, so it never overrides —
      // the canonical number stands. A plain leading number still wins.
      const typedM = /^\s*(\d+)\b(?!\s*-\s*\d)/.exec(String(options.typedAddress));
      if (typedM) houseNumber = parseInt(typedM[1], 10);
    }
    // "123 MAIN ST APT 4" must audit MAIN ST, not a street named MAIN ST APT 4.
    const streetLabel = stripUnitDesignators(m[2].trim(), { bareUnit: true });
    if (streetLabel.length < 3) return null;
    // Query WITHOUT the suffix for recall (counties abbreviate differently),
    // then extract numbers with the full street tokens for precision.
    // A numbered route ("SR 70 E") has no suffix to strip, and its trailing
    // direction is part of the roll's spelling, not the street name — query
    // the bare "SR 70" so a roll row without the direction is still found.
    const route = parseCountyRouteLabel(streetLabel);
    const likeText = route ? `${route.type} ${route.number}` : (removeStreetSuffix(streetLabel) || streetLabel);
    const typedSuffix = extractStreetSuffix(streetLabel);
    // No serviced county → the loop below never answers and the audit
    // returns null (no signal) through the !anyAnswered exit.
    const counties = auditCountyCandidates(address, geoContext);
    // ZIP scope: the customer-typed ZIP wins over the canonical/geocoded one
    // (Google can rewrite the ZIP while snapping). When a typed address was
    // supplied but carries NO ZIP, do NOT fall back to the canonical ZIP —
    // Google may have snapped a city-only entry to a neighboring ZIP, and
    // scoping to it would validate/flag against the geocoder's guess (codex
    // P2 #2718). No ZIP → county-wide audit, exactly the pre-ZIP behavior.
    const typedZip = options.typedAddress
      ? extractAuditZip(options.typedAddress)
      : extractAuditZip(address);

    // End-pinned like the relaxed pattern below: `\b` alone would let
    // "123 MAIN ST" prefix-match a "123 MAIN ST CIR" roll row and fake an
    // exact match for a different street.
    const strictPattern = new RegExp(`\\b(\\d+)\\s+${escapeAuditRegex(streetLabel)}(?=\\s*(?:[;,]|$))`, 'gi');
    // The relaxed fallback (suffix formatting mismatch between typed address
    // and roll) still requires the street NAME to end there — and when the
    // typed address HAS a suffix, the roll's suffix must be THAT suffix or
    // absent, never a different one: "100 PINE WAY" must not match
    // "100 PINE RD" (different street) or "100 PINE RIDGE WAY" (longer name).
    const relaxedSuffixAlt = typedSuffix ? escapeAuditRegex(typedSuffix) : AUDIT_SUFFIX_ALT;
    // Same pinning for a typed post-suffix direction: "123 17TH ST E" must
    // not collect numbers from "123 17TH ST W" — a directional pair is two
    // different streets. A roll row that omits the direction still matches
    // (formatting variance), a DIFFERENT direction never does.
    const typedDirection = extractPostSuffixDirection(streetLabel);
    const relaxedDirectionAlt = typedDirection ? escapeAuditRegex(typedDirection) : POST_DIRECTION_ALT;
    // Route rows put the direction straight after the number with no suffix
    // between ("9155 SR 70 E" typed as "9155 FL-70": formatting variance,
    // not a different street), may carry a pre-direction ("N US 41") or a
    // spelled "HWY"/"RD" tail, and a DIFFERENT direction is still a
    // different road — "SR 64 E" vs "SR 64 W". The typed direction pins BOTH
    // positions: a roll row may write it before or after the number, so
    // "123 US 41 N" must not accept "123 S US 41" through the prefix slot.
    const routeDirectionAlt = route?.direction ? escapeAuditRegex(route.direction) : '[NSEW]{1,2}';
    const relaxedPattern = route
      ? new RegExp(
        `\\b(\\d+)\\s+(?:${routeDirectionAlt}\\s+)?`
        + `${escapeAuditRegex(likeText)}(?:\\s+(?:HWY|RD))?`
        + `(?:\\s+${routeDirectionAlt})?(?=\\s*(?:[;,]|$))`,
        'gi',
      )
      : new RegExp(
        `\\b(\\d+)\\s+${escapeAuditRegex(likeText)}(?:\\s+${relaxedSuffixAlt}(?:\\s+${relaxedDirectionAlt})?)?(?=\\s*(?:[;,]|$))`,
        'gi',
      );

    // Multi-situs rows are split on ';' and each piece runs through
    // normalizeCountyStreetLine, so a roll that spells suffixes/directions
    // out ("123 MAIN STREET", "123 17TH STREET EAST") compares against the
    // same abbreviated form as the typed street — and the end-pinned
    // patterns see one address per piece.
    // number → Set of roll ZIPs it was seen in (null = row ZIP unknown).
    const collect = (situs, zips, pattern) => {
      const numbers = new Map();
      situs.forEach((s, index) => {
        const zip = (Array.isArray(zips) && zips[index]) || null;
        for (const piece of String(s).split(';')) {
          // Roll rows can carry their own secondary designator ('123 MAIN ST
          // APT 4') — strip it like the typed side, or the end-pinned
          // patterns reject a street that IS on the roll.
          const norm = stripUnitDesignators(normalizeCountyStreetLine(piece), { bareUnit: true });
          if (!norm) continue;
          for (const hit of norm.matchAll(pattern)) {
            const n = parseInt(hit[1], 10);
            if (!numbers.has(n)) numbers.set(n, new Set());
            numbers.get(n).add(zip);
          }
        }
      });
      return numbers;
    };
    const mergeNumbers = (target, extra) => {
      for (const [n, zipSet] of extra) {
        if (!target.has(n)) target.set(n, new Set());
        for (const z of zipSet) target.get(n).add(z);
      }
      return target;
    };
    // A row only falls out of scope when it HAS a ZIP and it isn't the typed
    // one — unknown row ZIPs stay in scope (fail-open, never manufactures a
    // mismatch out of missing data).
    // The targeted "<number> %<street>" query (truncated-page fallback). A
    // row can carry a direction BETWEEN the number and the street
    // ("123 N US 41", "123 NE US HWY 41"), which a LIKE on "123 US 41" never
    // reaches; the mid-pattern wildcard does, and the direction-pinned
    // patterns still decide what counts.
    const queryTargeted = (county) => queryStreetSitusAddresses(county, likeText, { ...options, houseNumber });
    const zipCompatible = (zipSet) => !typedZip || !zipSet || [...zipSet].some((z) => !z || z === typedZip);
    const scopedNumbers = (map) => {
      const out = new Set();
      for (const [n, zipSet] of map) if (zipCompatible(zipSet)) out.add(n);
      return out;
    };
    const otherZipsFor = (map, n) => [...(map.get(n) || [])].filter((z) => z && z !== typedZip).sort();

    // queryStreetSitusAddresses returns { situs: [] } for "roll answered, no
    // matches" and null for a failure. Fail-open rule: an exact match is
    // positive evidence and returns immediately, but every NEGATIVE verdict
    // (number missing, street not found) requires ALL candidate counties to
    // have answered — if any query failed, the missing evidence could have
    // lived exactly there, so the audit returns null (no signal) instead.
    let anyAnswered = false;
    let anyFailed = false;
    let missingVerdict = null;
    let zipMismatchVerdict = null;
    for (const county of counties) {
      const result = await queryStreetSitusAddresses(county, likeText, options);
      if (result === null) { anyFailed = true; continue; }
      anyAnswered = true;
      if (!result.situs.length) continue;

      // Strict and relaxed matches are merged, never relaxed-as-fallback: one
      // road's rows mix spellings ("7100 SR 70" beside "7000 SR 70 E"), and a
      // strict hit must not hide a same-street row that only the relaxed
      // (suffix/direction-pinned) pattern reads — the targeted queries below
      // already merge both the same way.
      const numbers = mergeNumbers(
        collect(result.situs, result.zips, strictPattern),
        collect(result.situs, result.zips, relaxedPattern),
      );
      if (!numbers.size) {
        // A truncated page with no matched rows proves nothing — the street
        // could live entirely in the unreturned rows. Try the targeted
        // exact-number query; a hit is positive evidence, anything else
        // makes this county inconclusive (suppresses negative verdicts).
        if (result.truncated) {
          const targeted = await queryTargeted(county);
          if (targeted === null) { anyFailed = true; continue; }
          const tNumbers = mergeNumbers(
            collect(targeted.situs, targeted.zips, strictPattern),
            collect(targeted.situs, targeted.zips, relaxedPattern),
          );
          if (tNumbers.has(houseNumber)) {
            if (zipCompatible(tNumbers.get(houseNumber))) {
              return {
                county,
                houseNumber,
                streetLabel,
                streetExists: true,
                hasExactMatch: true,
                parcelCount: targeted.situs.length,
                nearestNumbers: [],
              };
            }
            zipMismatchVerdict = zipMismatchVerdict || {
              county,
              houseNumber,
              streetLabel,
              streetExists: true,
              hasExactMatch: false,
              parcelCount: targeted.situs.length,
              nearestNumbers: [],
              typedZip,
              numberInOtherZips: otherZipsFor(tNumbers, houseNumber),
            };
            continue;
          }
          anyFailed = true; // inconclusive — not proof the street is missing
        }
        continue;
      }

      let hasExactMatch = numbers.has(houseNumber);
      let targetedRan = false;
      // The 2000-row page cap can hide the real number on a long street — a
      // truncated "missing" is not evidence. Confirm with a targeted query,
      // and only accept it when the collected numbers actually CONTAIN the
      // typed number ("57" must not ride a LIKE hit on "4857").
      if (!hasExactMatch && result.truncated) {
        const targeted = await queryTargeted(county);
        if (targeted === null) { anyFailed = true; continue; }
        targetedRan = true;
        const targetedNumbers = mergeNumbers(
          collect(targeted.situs, targeted.zips, strictPattern),
          collect(targeted.situs, targeted.zips, relaxedPattern),
        );
        if (targetedNumbers.has(houseNumber)) {
          hasExactMatch = true;
          mergeNumbers(numbers, targetedNumbers);
        }
      }
      // Same page-cap rule for ZIPs: a truncated page that shows the number
      // ONLY in another ZIP may simply be missing the in-ZIP row past the
      // 2000-row cap. Confirm with the targeted query (which returns every
      // row for this number) before a wrong-ZIP verdict can form (codex P2
      // #2718).
      if (hasExactMatch && result.truncated && !targetedRan
          && !zipCompatible(numbers.get(houseNumber))) {
        const targeted = await queryTargeted(county);
        if (targeted === null) { anyFailed = true; continue; }
        mergeNumbers(numbers, mergeNumbers(
          collect(targeted.situs, targeted.zips, strictPattern),
          collect(targeted.situs, targeted.zips, relaxedPattern),
        ));
      }

      const scoped = scopedNumbers(numbers);
      if (hasExactMatch && zipCompatible(numbers.get(houseNumber))) {
        return {
          county,
          houseNumber,
          streetLabel,
          streetExists: true,
          hasExactMatch: true,
          parcelCount: result.situs.length,
          nearestNumbers: [],
        };
      }
      if (hasExactMatch) {
        // The number exists on this street — but only in a different ZIP.
        // Grid street names repeat across cities ("51ST AVE E" lives in both
        // Bradenton and Palmetto), so a county-wide hit here would validate
        // the wrong city's premise. Not an exact match; the panel flags it.
        zipMismatchVerdict = zipMismatchVerdict || {
          county,
          houseNumber,
          streetLabel,
          streetExists: true,
          hasExactMatch: false,
          parcelCount: result.situs.length,
          nearestNumbers: scoped.size ? nearestHouseNumbers(scoped, houseNumber) : [],
          typedZip,
          numberInOtherZips: otherZipsFor(numbers, houseNumber),
        };
        continue;
      }

      const verdict = {
        county,
        houseNumber,
        streetLabel,
        streetExists: true,
        hasExactMatch: false,
        parcelCount: result.situs.length,
        // Nearest neighbors from the typed ZIP only — a suggestion from
        // another city would tell the operator to "fix" the number toward a
        // premise in the wrong city, the exact miss ZIP scoping exists to
        // prevent. No ZIP typed → scoped IS the county-wide set (codex P2
        // #2718).
        nearestNumbers: scoped.size ? nearestHouseNumbers(scoped, houseNumber) : [],
        typedZip,
      };
      missingVerdict = missingVerdict || verdict;
    }
    if (anyFailed) return null;
    if (zipMismatchVerdict) return zipMismatchVerdict;
    if (missingVerdict) return missingVerdict;
    if (!anyAnswered) return null;

    // Every serviced county answered but the street isn't on any roll — a
    // misspelled street name or a brand-new plat.
    return {
      county: counties[0],
      houseNumber,
      streetLabel,
      streetExists: false,
      hasExactMatch: false,
      parcelCount: 0,
      nearestNumbers: [],
    };
  } catch {
    return null;
  }
}

function pickManateeSearchResult(data, address) {
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  if (!rows.length) return null;

  const cols = Array.isArray(data?.cols) ? data.cols : [];
  const parcelIdx = findPaoColumnIndex(cols, ['Parcel ID', 'Parcel']);
  const addressIdx = findPaoColumnIndex(cols, ['Situs Address', 'Address']);
  const cityIdx = findPaoColumnIndex(cols, ['Postal City', 'City']);

  const target = normalizeCountyStreetLine(address);
  const targetNoSuffix = removeStreetSuffix(target);
  const targetNumber = target.match(/^\d+/)?.[0] || null;
  const requiresCityMatch = shouldRequireManateeResultCityMatch(address);
  const targetCity = requiresCityMatch ? extractCommaCity(address) : null;
  if (requiresCityMatch && !targetCity) return null;
  const candidates = rows
    .flatMap((row) => {
      const parcelId = cleanPaoCell(row[parcelIdx >= 0 ? parcelIdx : 0]);
      const city = cleanPaoCell(row[cityIdx >= 0 ? cityIdx : 4]);
      // Master parcels (land-lease mobile-home parks especially) come back as
      // ONE row whose situs cell is a ';'-delimited list of every address on
      // the parcel — cleanPaoCell would join the list into a single line the
      // number/exact filters can never match, so an in-park address silently
      // missed the roll. One candidate per situs line, each carrying how many
      // addresses share the parcel (situsCount > 1 flips the master-parcel
      // handling in parseManateePaoRecord). Same split rule as the audit's
      // collect().
      const situsLines = splitPaoSitusCell(row[addressIdx >= 0 ? addressIdx : 3]);
      return situsLines.map((situsAddress) => ({
        parcelId,
        situsAddress,
        city,
        situsCount: situsLines.length,
      }));
    })
    .map((row) => ({ ...row, normalizedAddress: normalizeCountyStreetLine(row.situsAddress) }))
    .filter((row) => row.parcelId && row.situsAddress)
    .filter((row) => {
      if (targetNumber && !row.normalizedAddress.startsWith(`${targetNumber} `)) return false;
      if (targetCity && normalizeCountyCityName(row.city) !== targetCity) return false;
      return true;
    });

  const exactMatches = candidates.filter((row) => row.normalizedAddress === target);
  const exactMatch = pickUniqueManateeMatch(exactMatches, address);
  if (exactMatch) return exactMatch;
  if (exactMatches.length > 1) return null;

  const prefixMatches = candidates.filter((row) => row.normalizedAddress.startsWith(`${target} `));
  const prefixMatch = pickUniqueManateeMatch(prefixMatches, address);
  if (prefixMatch) return prefixMatch;

  const relaxedMatches = candidates.filter((row) => isRelaxedManateeStreetMatch(row.normalizedAddress, target, targetNoSuffix));
  if (relaxedMatches.length === 1 && shouldQueryManateePAO(address)) {
    return cleanManateeSearchMatch(relaxedMatches[0]);
  }
  return null;
}

function shouldRequireManateeResultCityMatch(address) {
  const zip = extractAddressZip(address);
  // PAO postal city can differ from the entered municipality; require it when
  // the ZIP cannot disambiguate the Manatee parcel search by itself.
  if (zip && MANATEE_SHARED_ZIPS.has(zip)) return true;
  return !(zip && MANATEE_ZIPS.has(zip));
}

// Two normalized route addresses name the same premise when house number,
// route type/number and unit tail agree and the directions do not conflict:
// a roll row that omits the typed direction ("9155 SR 70" vs typed
// "9155 SR 70 E") is formatting variance, like the audit treats it; an
// OPPOSITE direction ("SR 70 W") is a different road. Null when either side
// is not a route address — callers keep their own rules for ordinary streets.
function routeAddressMatch(normalizedAddress, target) {
  const parse = (value) => {
    const m = /^(\d+[A-Z]?)\s+(.+)$/.exec(String(value || ''));
    if (!m) return null;
    const label = stripUnitDesignators(m[2]);
    const route = parseCountyRouteLabel(label);
    if (!route) return null;
    const tail = m[2].startsWith(label) ? m[2].slice(label.length).trim() : '';
    return { house: m[1], route, tail };
  };
  const a = parse(normalizedAddress);
  const b = parse(target);
  if (!a || !b) return null;
  if (a.house !== b.house || a.route.type !== b.route.type || a.route.number !== b.route.number) return false;
  if (a.tail !== b.tail) return false;
  return !a.route.direction || !b.route.direction || a.route.direction === b.route.direction;
}

function isRelaxedManateeStreetMatch(normalizedAddress, target, targetNoSuffix) {
  const route = routeAddressMatch(normalizedAddress, target);
  if (route !== null) return route;
  const targetSuffix = extractStreetSuffix(target);
  const resultSuffix = extractStreetSuffix(normalizedAddress);
  if (targetSuffix && resultSuffix !== targetSuffix) return false;

  const targetDirection = extractPostSuffixDirection(target);
  const resultDirection = extractPostSuffixDirection(normalizedAddress);
  if (targetDirection && resultDirection !== targetDirection) return false;

  return removeStreetSuffix(normalizedAddress) === targetNoSuffix;
}

function pickUniqueManateeMatch(matches, address) {
  const uniqueMatches = dedupeManateeMatches(matches);
  if (uniqueMatches.length === 1) return cleanManateeSearchMatch(uniqueMatches[0]);
  if (uniqueMatches.length < 2) return null;

  const targetCity = extractCommaCity(address);
  if (!targetCity) return null;

  const cityMatches = uniqueMatches.filter((row) => normalizeCountyCityName(row.city) === targetCity);
  return cityMatches.length === 1 ? cleanManateeSearchMatch(cityMatches[0]) : null;
}

function dedupeManateeMatches(matches) {
  const unique = new Map();
  for (const row of matches) {
    const key = [
      row.parcelId,
      row.normalizedAddress,
      normalizeCountyCityName(row.city),
    ].join('|');
    if (!unique.has(key)) unique.set(key, row);
  }
  return [...unique.values()];
}

function cleanManateeSearchMatch(row) {
  const { normalizedAddress, ...match } = row;
  return match;
}

function pickSarasotaSearchResult(html, address, finalUrl = '') {
  const detailParcelId = extractSarasotaDetailParcelId(html, finalUrl);
  if (detailParcelId) {
    const situsAddress = extractSarasotaSitusAddress(html);
    const match = {
      parcelId: detailParcelId,
      situsAddress,
      city: extractCountyResultCity(situsAddress),
      detailUrl: sarasotaDetailUrl(detailParcelId),
    };
    return isUniqueCountyAddressMatch([match], address, shouldRequireSarasotaResultCityMatch(address));
  }

  const rows = parseSarasotaSearchResults(html);
  return isUniqueCountyAddressMatch(rows, address, shouldRequireSarasotaResultCityMatch(address));
}

function parseSarasotaSearchResults(html) {
  const rows = [];
  const seen = new Set();
  const re = /<a\b[^>]*href=["']\/propertysearch\/parcel\/details\/(\d+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = re.exec(String(html || '')))) {
    const parcelId = match[1];
    const text = cleanHtmlText(match[2]);
    if (!text || /^\d+$/.test(text) || /^see more/i.test(text)) continue;

    const key = `${parcelId}|${normalizeCountyStreetLine(text)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      parcelId,
      situsAddress: text,
      city: extractCountyResultCity(text),
      detailUrl: sarasotaDetailUrl(parcelId),
    });
  }
  return rows;
}

function pickCharlotteAddressResult(data, address) {
  const rows = (Array.isArray(data?.features) ? data.features : [])
    .map((feature) => feature?.attributes || {})
    .filter((row) => row.ACCOUNT && row.STANDARD)
    .filter((row) => !row.ACTIVE || String(row.ACTIVE).toUpperCase() === 'Y')
    .map((row) => ({
      parcelId: cleanHtmlText(row.ACCOUNT),
      situsAddress: cleanHtmlText(row.STANDARD),
      city: cleanHtmlText(row.POSTOFFICE),
      zipCode: cleanHtmlText(row.ZIPCODE),
      detailUrl: charlotteRecordUrl(row.ACCOUNT),
    }));
  return isUniqueCountyAddressMatch(rows, address, shouldRequireCharlotteResultCityMatch(address));
}

// BasicSearch rows carry the situs as one "STREET, CITY" string and flag
// confidential (protected-party) records, which come back address-less.
function pickHillsboroughAddressResult(data, address) {
  const rows = (Array.isArray(data) ? data : [])
    .filter((row) => row?.pin && row?.address)
    .map((row) => {
      const { situsAddress, city } = splitHillsboroughSitusAddress(row.address);
      return {
        parcelId: cleanHtmlText(row.pin),
        folio: cleanHtmlText(row.folio),
        situsAddress,
        city,
      };
    });
  // City match is ALWAYS required (codex P2 #3220 r1): BasicSearch scans the
  // whole county by street string and its rows carry no ZIP to cross-check,
  // so the situs city is the only evidence tying a unique street/number match
  // to the typed address — without it, a mistyped Ruskin address whose street
  // exists in exactly one OTHER Hillsborough city would price that parcel.
  // Canonical (geocoded) lookup addresses always carry a city; a city-less
  // raw string degrades to the AI fallback instead of guessing.
  return isUniqueCountyAddressMatch(rows, address, true);
}

function splitHillsboroughSitusAddress(value) {
  const text = cleanHtmlText(value);
  const lastComma = text.lastIndexOf(',');
  if (lastComma === -1) return { situsAddress: text, city: '' };
  return {
    situsAddress: text.slice(0, lastComma).trim(),
    city: text.slice(lastComma + 1).trim(),
  };
}

function isUniqueCountyAddressMatch(rows, address, requiresCityMatch) {
  const target = normalizeCountyStreetLine(address);
  const targetCity = requiresCityMatch ? extractCommaCity(address) : null;
  if (!target || (requiresCityMatch && !targetCity)) return null;

  // City scope FIRST, then exact-before-loose: an exact-direction row in
  // another city must not shadow a direction-less row in the typed city
  // (Hillsborough always requires the city).
  const inCity = rows
    .map((row) => ({ ...row, normalizedAddress: normalizeCountyStreetLine(row.situsAddress) }))
    .filter((row) => row.parcelId && row.situsAddress)
    .filter((row) => !targetCity
      || (normalizeCountyCityName(row.city) || extractCountyResultCity(row.situsAddress)) === targetCity);
  // Exact equality first; only when nothing is exact may a route row that
  // omits the typed direction stand in (routeAddressMatch) — and the
  // uniqueness rule below still refuses an ambiguous pair.
  const exact = inCity.filter((row) => row.normalizedAddress === target);
  const matches = exact.length ? exact : inCity.filter((row) => routeAddressMatch(row.normalizedAddress, target) === true);

  const unique = dedupeCountyMatches(matches);
  if (unique.length !== 1) return null;

  const { normalizedAddress, ...match } = unique[0];
  return match;
}

function dedupeCountyMatches(matches) {
  const unique = new Map();
  for (const row of matches) {
    const key = [
      row.parcelId,
      row.normalizedAddress,
      normalizeCountyCityName(row.city),
      row.zipCode || '',
    ].join('|');
    if (!unique.has(key)) unique.set(key, row);
  }
  return [...unique.values()];
}

function shouldRequireSarasotaResultCityMatch(address) {
  const zip = extractAddressZip(address);
  if (zip && SARASOTA_SHARED_ZIPS.has(zip)) return true;
  return !(zip && SARASOTA_ZIPS.has(zip));
}

function shouldRequireCharlotteResultCityMatch(address) {
  const zip = extractAddressZip(address);
  if (zip && CHARLOTTE_SHARED_ZIPS.has(zip)) return true;
  return !(zip && CHARLOTTE_ZIPS.has(zip));
}

function extractCountyResultCity(value) {
  const normalized = normalizeCountyCityName(String(value || '')
    .replace(/\b\d{5}(?:-\d{4})?\s*$/i, ''))
    .replace(/\s+FL(?:ORIDA)?$/, '')
    .trim();
  return extractTrailingCountyCity(normalized) || '';
}

function extractSarasotaDetailParcelId(html, finalUrl = '') {
  return String(finalUrl || '').match(/\/propertysearch\/parcel\/details\/(\d+)/i)?.[1]
    || String(html || '').match(/Property Record Information for\s+(\d+)/i)?.[1]
    || null;
}

function extractSarasotaSitusAddress(html) {
  return cleanHtmlText(String(html || '').match(/Situs Address:\s*<\/li>\s*<li[^>]*>([\s\S]*?)<\/li>/i)?.[1]);
}

function sarasotaDetailUrl(parcelId) {
  return `${SARASOTA_PAO_DETAIL_URL}/${encodeURIComponent(parcelId)}`;
}

function charlotteRecordUrl(parcelId) {
  const params = new URLSearchParams({
    acct: String(parcelId || '').trim(),
    gen: 'T',
    tax: 'T',
    bld: 'T',
    oth: 'T',
    sal: 'T',
    lnd: 'T',
    leg: 'T',
  });
  return `${CHARLOTTE_PAO_RECORD_URL}?${params.toString()}`;
}

function escapeArcgisSqlLiteral(value) {
  return String(value || '').replace(/'/g, "''");
}

// ── County extra features → pool facts ──
// FL property appraisers assess pools, screen cages, and spas as taxable
// extra features (XFOB), so their presence on the roll is county-grade
// evidence — and their ABSENCE on a successfully parsed roll is meaningful
// too. hasPool is therefore tri-state: true/false only when the county's
// features table was actually parsed; undefined (→ null on the record) when
// the table/model was unavailable, so a layout change or fetch failure can
// never masquerade as "no pool".
const POOL_FEATURE_RE = /\bPOOL\b/i;
// Rows that mention POOL but are not the pool itself (deck/heater/cage/etc.
// can outlive or precede the pool on the roll).
const POOL_FEATURE_EXCLUDE_RE = /DECK|HEATER|ENCLOS|CAGE|SCREEN|BATH|EQUIP|HOUSE/i;
const POOL_CAGE_FEATURE_RE = /\bCAGE\b|(?:SCREEN(?:ED)?|POOL)[\s,-]*ENCLOSURE/i;
const SPA_FEATURE_RE = /\bSPA\b|JACUZZI|HOT\s*TUB|WHIRLPOOL/i;

// features: [{ description, sqft }] from one county's parsed table.
// Assessed ground-cover improvements that displace turf. Manatee's features
// roll carries an explicit Impervious YES/NO per row — the county's own
// classification is authoritative when present (live probe: it marks the
// pool, spa, and pool deck YES and the screen CAGE NO — mesh doesn't seal
// the ground; the deck beneath is its own YES row). Counties without the
// flag fall back to a conservative keyword classification mirroring those
// semantics: pools, patios, decks, porches, driveways, walkways, and
// detached structures (garages/sheds — assessed footprints that seal the
// ground, which Manatee's flag already counts) count; cages/screens,
// vertical features (fence/wall), and equipment don't.
const IMPERVIOUS_FEATURE_RE = /\b(POOL|PATIO|DECK|PORCH|DRIVEWAY|WALKWAY|SIDEWALK|CARPORT|PAVER|SPA|GARAGE|SHED)\b/i;
const IMPERVIOUS_FEATURE_EXCLUDE_RE = /CAGE|ENCLOS|SCREEN|HEATER|EQUIP|BATH|DOCK|BOAT|LIFT|FENCE|WALL|SOLAR/i;

// Pool-family surfaces (pool/spa/deck/patio) — the impervious rows that
// normally sit INSIDE a screen cage. Deliberately over-inclusive (patio
// counts even though some patios are uncaged): over-counting the family
// shrinks the cage's net non-turf slice below, which under-subtracts from
// the turf ceiling — the safe direction for an upper bound.
const POOL_FAMILY_FEATURE_RE = /\b(POOL|SPA|DECK|PATIO)\b/i;

// Returns { imperviousAreaSf, poolImperviousSf } — total assessed
// impervious sqft for the parcel, plus the pool-family (pool/spa/deck/
// patio) subset used to net the screen cage out of the turf ceiling.
// Tri-state like hasPool: callers that never parsed a features table
// return {} upstream (both fields stay null on the record); a parsed
// table with zero impervious rows is a meaningful 0.
function imperviousFactsFromFeatures(features) {
  if (!Array.isArray(features)) return {};
  let total = 0;
  let poolFamily = 0;
  for (const item of features) {
    const sqft = coerceInt(item?.sqft, 1, 200000);
    if (!sqft) continue;
    const description = String(item?.description || '');
    const flag = item?.impervious == null || String(item.impervious).trim() === ''
      ? null
      : /^Y/i.test(String(item.impervious).trim());
    const counts = flag != null
      ? flag
      : (IMPERVIOUS_FEATURE_RE.test(description) && !IMPERVIOUS_FEATURE_EXCLUDE_RE.test(description));
    if (counts) {
      total += sqft;
      if (POOL_FAMILY_FEATURE_RE.test(description)) poolFamily += sqft;
    }
  }
  return { imperviousAreaSf: total, poolImperviousSf: poolFamily };
}

// Detached structures + waterfront structures from the same assessed rows.
// Attached garages live in the building data, not the features roll — a
// GARAGE row here is the detached kind, an entry-point surface the building
// record can't see. A dock/boat-lift/davit row is positive water-adjacency
// evidence: a parcel with an assessed dock IS on water regardless of what
// vision concluded. Tri-state like hasPool: callers that never parsed a
// table return {} upstream; parsed-with-no-rows is a meaningful false.
const DETACHED_GARAGE_FEATURE_RE = /\bGARAGE\b/i;
const DOCK_FEATURE_RE = /\bDOCK\b|BOAT\s*LIFT|BOATLIFT|\bDAVIT\b/i;

function garageDockFactsFromFeatures(features) {
  if (!Array.isArray(features)) return {};
  const facts = { hasDetachedGarage: false, detachedGarageSqft: null, hasDock: false };
  for (const item of features) {
    const description = String(item?.description || '');
    const sqft = coerceInt(item?.sqft, 1, 200000);
    if (DETACHED_GARAGE_FEATURE_RE.test(description)) {
      facts.hasDetachedGarage = true;
      // Largest structure wins when multiple garage rows exist.
      if (sqft && sqft > (facts.detachedGarageSqft || 0)) facts.detachedGarageSqft = sqft;
    } else if (DOCK_FEATURE_RE.test(description)) {
      facts.hasDock = true;
    }
  }
  return facts;
}

function poolFactsFromFeatures(features) {
  if (!Array.isArray(features)) return {};
  const facts = { hasPool: false, poolAreaSqft: null, poolCageSqft: null, hasSpa: false };
  for (const item of features) {
    const description = String(item?.description || '');
    const sqft = coerceInt(item?.sqft, 1, 100000);
    if (POOL_FEATURE_RE.test(description) && !POOL_FEATURE_EXCLUDE_RE.test(description)) {
      facts.hasPool = true;
      if (sqft && !facts.poolAreaSqft) facts.poolAreaSqft = sqft;
    } else if (POOL_CAGE_FEATURE_RE.test(description)) {
      // Largest cage wins when multiple enclosure rows exist.
      if (sqft && sqft > (facts.poolCageSqft || 0)) facts.poolCageSqft = sqft;
    } else if (SPA_FEATURE_RE.test(description)) {
      facts.hasSpa = true;
    }
  }
  return facts;
}

// Manatee pao-model-features.php rows: Description + Area (sqft).
function manateePoolFeatures(features) {
  if (!Array.isArray(features?.cols) || !Array.isArray(features?.rows)) return {};
  const rows = parsePaoRows(features);
  const mapped = rows.map((row) => ({
    description: row.Description,
    sqft: row.Area,
    impervious: row.Impervious,
  }));
  return {
    ...poolFactsFromFeatures(mapped),
    ...imperviousFactsFromFeatures(mapped),
    ...garageDockFactsFromFeatures(mapped),
  };
}

// Sarasota detail page "Extra Features" grid (no id/caption — heading only):
// Description + Units, where Units is sqft only when Unit Type is SF.
function sarasotaPoolFeatures(detailHtml) {
  const table = findHtmlTableAfterHeading(detailHtml, 'Extra Features');
  if (!table) return {};
  const rows = parseHtmlTableRows(table);
  const mapped = rows.map((row) => ({
    description: row.Description,
    sqft: /^SF$/i.test(String(row['Unit Type'] || '').trim()) ? row.Units : null,
  }));
  return {
    ...poolFactsFromFeatures(mapped),
    ...imperviousFactsFromFeatures(mapped),
    ...garageDockFactsFromFeatures(mapped),
  };
}

// Charlotte Show_Parcel "Land Improvement Information" table (oth=T, already
// requested): Description + Size; sq-ft rows label themselves "(sq. Ft.)".
function charlottePoolFeatures(detailHtml) {
  const table = findHtmlTableByCaption(detailHtml, 'Land Improvement Information');
  if (!table) return {};
  const rows = parseHtmlTableRows(table);
  const mapped = rows.map((row) => ({ description: row.Description, sqft: row.Size }));
  return {
    ...poolFactsFromFeatures(mapped),
    ...imperviousFactsFromFeatures(mapped),
    ...garageDockFactsFromFeatures(mapped),
  };
}

// Hillsborough ParcelData extraFeatures rows are COUNT-based ("POOL 01
// SCREENED" / "POOL 01 NO ENCL", units "1", width/length 0) — NOT the
// description+sqft shape the shared poolFactsFromFeatures expects. Feeding it
// those rows would (a) read a screened-pool home as hasPool:false, because
// SCREEN* sits in POOL_FEATURE_EXCLUDE_RE (it labels cage rows in the other
// counties' vocab, but is part of the pool row itself here), and (b) read the
// "1" unit count as pool sqft. Presence-only adapter: tri-state true/false,
// areas stay null (the Hillsborough roll carries no feature sqft).
function hillsboroughPoolFeatures(extraFeatures) {
  if (!Array.isArray(extraFeatures)) return {};
  const facts = { hasPool: false, poolAreaSqft: null, poolCageSqft: null, hasSpa: false };
  for (const item of extraFeatures) {
    const description = String(item?.description || '').toUpperCase();
    if (/^POOL\b/.test(description) && !/HEATER|BATH|EQUIP|HOUSE/.test(description)) {
      facts.hasPool = true;
    } else if (SPA_FEATURE_RE.test(description)) {
      facts.hasSpa = true;
    }
  }
  return facts;
}

const SINGLE_HOME_MULTI_SITUS_EXCLUDE_DESC_RE = /duplex|triplex|quad|multi[-\s]*family|apartment|park|common|vacant|commercial/i;
const SINGLE_HOME_MH_DESC_RE = /\bMH\b|mobile|manufactured/i;
const SINGLE_HOME_MULTI_SITUS_TOLERANCE = 0.10;

function withinRelativeTolerance(a, b, tolerance = SINGLE_HOME_MULTI_SITUS_TOLERANCE) {
  const n1 = Number(a);
  const n2 = Number(b);
  if (!(n1 > 0 && n2 > 0)) return false;
  return Math.abs(n1 - n2) / Math.max(n1, n2) <= tolerance;
}

function manateeSingleHomeDorAllowed(parcelAttrs) {
  const code = String(parcelAttrs?.dorUseCode || '').trim();
  const desc = String(parcelAttrs?.landUseDescription || '');
  if (SINGLE_HOME_MULTI_SITUS_EXCLUDE_DESC_RE.test(desc)) return false;
  if (code === '01' || code === '0100' || code === '02' || code === '0200') return true;
  if (code === '04' || code === '0400') return SINGLE_HOME_MH_DESC_RE.test(desc);
  return false;
}

// Single-home parcel with an alias/renumbered second situs address on Manatee PAO
// (situsCount === 2). Fail-closed: requires GIS parcel-roll confirmation (exact 1
// residential unit, single-home DOR code, non-park/non-commercial), exactly 1 RES
// Single Family building on PAO, and GIS-to-PAO living-area + lot-size agreement
// within 10% so duplexes, stacked condos, multi-building lots, and parks stay slim.
function isManateeSingleHomeAliasParcel({
  situsCount, parcelAttrs, parkParcel, buildingRows, primaryBuilding, propertyType, paoSqft, lotSize,
}) {
  if (situsCount !== 2 || !parcelAttrs || parkParcel) return false;
  if (isCommonAreaParcel(parcelAttrs) || parcelLooksCommercial(parcelAttrs)) return false;
  if (Number(parcelAttrs.residentialUnits) !== 1 || !manateeSingleHomeDorAllowed(parcelAttrs)) return false;
  if (buildingRows.length !== 1 || String(primaryBuilding?.Type || '').trim().toUpperCase() !== 'RES') return false;
  if (propertyType !== 'Single Family') return false;
  return withinRelativeTolerance(parcelAttrs.livingAreaSqft, paoSqft)
    && withinRelativeTolerance(parcelAttrs.lotSqft, lotSize);
}

function parseManateePaoRecord({ address, search, land, buildings, features, parcelAttrs }) {
  const buildingRows = parsePaoRows(buildings);
  const landRows = parsePaoRows(land);
  const primaryBuilding = pickPrimaryManateeBuilding(buildingRows);

  const lotSize = sumPaoLotSqFootage(landRows);
  const rooms = parseManateeRooms(primaryBuilding.Rooms);
  const propertyType = normalizeManateePropertyType(primaryBuilding.Type, primaryBuilding.Classification);
  const commercialSized = isCommercialBuildingType(propertyType);
  const sqftDetailed = coerceBuildingSqftDetailed(primaryBuilding.LivBus, commercialSized);
  const source = `${MANATEE_PAO_BASE}/parcel/?parid=${encodeURIComponent(search.parcelId)}`;

  // Multi-situs RESIDENTIAL parcel (a land-lease mobile-home park at
  // hundreds of addresses, a duplex at two): the typed address matched ONE
  // situs line, but every land and building row describes the WHOLE parcel
  // — a ~47-acre park lot or the other unit's half of a duplex must never
  // price a single home. Keep the identity facts (matched situs, parcel
  // link) and leave every per-unit dimension to AI/field sources;
  // _multiSitusParcel drives the panel's verify-flag, whose copy scales
  // with situsCount (park semantics only at association scale, ≥5).
  // Two narrow parcel-roll-confirmed exemptions keep the full parse:
  //   1. COMMERCIAL multi-situs parcels (shopping-center storefronts):
  //      parcel-level commercial DOR/land-use with zero residential units.
  //   2. SINGLE-HOME alias-situs parcels (owner 2026-12-15): situsCount === 2
  //      where GIS confirms exact 1 residential unit + single-home DOR code
  //      (01/02, or 04 MH-only), PAO has 1 RES Single Family building, and
  //      GIS living area and lot size agree with PAO within 10%.
  // Unavailable evidence (GIS outage) defaults to the slim record.
  const situsCount = search.situsCount || 1;
  const parkParcel = isMobileHomeParkParcel(parcelAttrs);
  const commercialParcelConfirmed = Boolean(parcelAttrs)
    && !parkParcel
    && parcelLooksCommercial(parcelAttrs)
    && !(Number(parcelAttrs.residentialUnits) > 0);
  const singleHomeAliasConfirmed = isManateeSingleHomeAliasParcel({
    situsCount,
    parcelAttrs,
    parkParcel,
    buildingRows,
    primaryBuilding,
    propertyType,
    paoSqft: sqftDetailed.pricingValue,
    lotSize,
  });
  if (situsCount > 1 && !commercialParcelConfirmed && !singleHomeAliasConfirmed) {
    return {
      squareFootage: null,
      lotSize: null,
      yearBuilt: null,
      bedrooms: null,
      bathrooms: null,
      stories: null,
      propertyType: null,
      constructionMaterial: null,
      roofType: null,
      source,
      confidence: 'high',
      county: 'Manatee',
      formattedAddress: [search.situsAddress, search.city, 'FL'].filter(Boolean).join(', ') || address,
      _multiSitusParcel: {
        situsCount,
        // Positive park identity from the parcel roll — keeps the flag copy
        // park-branded even at small counts (see the GIS-lane marker).
        ...(parkParcel ? { parkConfirmed: true } : {}),
      },
    };
  }

  return {
    // LivBus = Living/BUSINESS area — Manatee's building rows already cover
    // commercial; only the residential cap was hiding them.
    squareFootage: sqftDetailed.pricingValue,
    lotSize,
    yearBuilt: coerceInt(primaryBuilding.Yrblt, 1900, new Date().getFullYear() + 1),
    bedrooms: rooms.bedrooms,
    bathrooms: rooms.bathrooms,
    stories: coerceStoriesValue(primaryBuilding.Stories, { commercial: commercialSized }),
    propertyType,
    constructionMaterial: normalizeManateeConstruction(primaryBuilding['Const/ExtWall']),
    roofType: normalizeManateeRoof(primaryBuilding.RoofMaterial, primaryBuilding.RoofType),
    ...countyRoofDetail('manatee', primaryBuilding.RoofMaterial, primaryBuilding.RoofType),
    source,
    confidence: 'high',
    county: 'Manatee',
    formattedAddress: [search.situsAddress, search.city, 'FL'].filter(Boolean).join(', ') || address,
    ...manateePoolFeatures(features),
    // The uncapped fact when the pricing clamp changed it — the record must
    // not lie about the building even when the quote flow prices at the cap.
    ...(sqftDetailed.pricingAdjustment
      ? { _actuals: { buildingAreaSqft: sqftDetailed.actualValue, pricingAdjustment: sqftDetailed.pricingAdjustment } }
      : {}),
    // EVERY building row, raw-labeled — multi-building commercial parcels
    // must not collapse to their largest building. Sort-key bounds only;
    // these are preserved facts, not pricing inputs.
    _buildings: buildingRows.map((row) => ({
      description: row.Classification || row.Type || null,
      livingAreaSqft: coerceInt(row.LivBus, 1, 1000000),
      underRoofSqft: coerceInt(row.UnRoof, 1, 1000000),
      stories: coerceStoriesValue(row.Stories, { commercial: true }),
      yearBuilt: coerceInt(row.Yrblt, 1900, new Date().getFullYear() + 1),
    })),
  };
}

function parseSarasotaPaoRecord({ address, search, detailHtml, buildingDetailHtml }) {
  const buildingRows = parseHtmlTableRows(findHtmlTableById(detailHtml, 'Buildings'));
  const primaryBuilding = pickPrimaryHtmlBuilding(buildingRows, ['Living Area', 'Gross Area']);
  const propertyUse = extractHtmlStrongLabelValue(detailHtml, 'Property Use');
  const lotSize = coercePaoSqFootage(extractHtmlStrongLabelValue(detailHtml, 'Land Area'));
  const detailFacts = parseSarasotaBuildingDetail(buildingDetailHtml);
  const baths = coerceFloat(primaryBuilding.Baths, 0, 15);
  const halfBaths = coerceFloat(primaryBuilding['Half Baths'], 0, 15) || 0;
  const source = sarasotaDetailUrl(search.parcelId);
  const situsAddress = search.situsAddress || extractSarasotaSitusAddress(detailHtml);
  const city = search.city || extractCountyResultCity(situsAddress);
  const propertyType = normalizeCountyPropertyType(detailFacts.propertyType || propertyUse);
  const commercialSized = isCommercialBuildingType(propertyType);

  // The building-detail page's Finished Area arrives as a DETAILED result
  // (actual + pricing clamp) — re-coercing its already-capped legacy value
  // would erase the uncapped actual for detail-only commercial parcels.
  const sqftDetailed = (detailFacts.squareFootageDetailed?.pricingValue != null)
    ? detailFacts.squareFootageDetailed
    : coerceFirstBuildingSqftDetailed(
      [primaryBuilding['Living Area'], ...(commercialSized ? [primaryBuilding['Gross Area']] : [])],
      commercialSized,
    );

  return {
    // Commercial buildings often carry only a Gross Area figure (no
    // living-area line), so the gross column joins the candidates there.
    squareFootage: sqftDetailed.pricingValue,
    lotSize,
    yearBuilt: coerceFirstInt([detailFacts.yearBuilt, primaryBuilding['Year Built']], 1900, new Date().getFullYear() + 1),
    bedrooms: coerceFirstInt([detailFacts.bedrooms, primaryBuilding.Beds], 1, 15),
    bathrooms: detailFacts.bathrooms ?? (baths == null ? null : baths + (halfBaths * 0.5)),
    stories: detailFacts.stories
      ?? coerceStoriesValue(primaryBuilding.Stories, { commercial: commercialSized }),
    propertyType,
    constructionMaterial: normalizeCountyConstruction(`${detailFacts.frame || ''} ${detailFacts.exteriorWalls || ''}`),
    roofType: normalizeCountyRoof(`${detailFacts.roofMaterial || ''} ${detailFacts.roofStructure || ''}`),
    ...countyRoofDetail('sarasota', detailFacts.roofMaterial, detailFacts.roofStructure),
    source,
    confidence: 'high',
    county: 'Sarasota',
    formattedAddress: situsAddress || [city, 'FL'].filter(Boolean).join(', ') || address,
    ...sarasotaPoolFeatures(detailHtml),
    ...(sqftDetailed.pricingAdjustment
      ? { _actuals: { buildingAreaSqft: sqftDetailed.actualValue, pricingAdjustment: sqftDetailed.pricingAdjustment } }
      : {}),
    // Every Buildings-table row, Living and Gross area kept as distinct
    // measurements (never interchangeable aliases).
    _buildings: buildingRows.map((row) => ({
      description: row['Building Type'] || row.Description || null,
      livingAreaSqft: coerceInt(row['Living Area'], 1, 1000000),
      grossAreaSqft: coerceInt(row['Gross Area'], 1, 1000000),
      stories: coerceStoriesValue(row.Stories, { commercial: true }),
      yearBuilt: coerceInt(row['Year Built'], 1900, new Date().getFullYear() + 1),
    })),
  };
}

function parseSarasotaBuildingDetail(html) {
  if (!html) return {};
  const bathrooms = coerceFloat(extractHtmlBulletValue(html, 'Bathrooms'), 0, 15);
  const halfBaths = coerceFloat(extractHtmlBulletValue(html, 'Half Baths'), 0, 15) || 0;
  const buildingType = extractHtmlBulletValue(html, 'Building Type');
  const detailCommercial = isCommercialBuildingType(normalizeCountyPropertyType(buildingType));
  // Detailed (uncapped-actual) form — the record parser must see the raw
  // Finished Area, not a pre-capped value, or a 270k sf building loses its
  // actual before the _actuals preservation ever runs.
  const squareFootageDetailed = coerceBuildingSqftDetailed(
    extractHtmlBulletValue(html, 'Finished Area S.F'),
    detailCommercial,
  );
  return {
    propertyType: buildingType,
    squareFootage: squareFootageDetailed.pricingValue,
    squareFootageDetailed,
    yearBuilt: coerceInt(extractHtmlBulletValue(html, 'Year Built'), 1900, new Date().getFullYear() + 1),
    bedrooms: coerceInt(extractHtmlBulletValue(html, 'Bedrooms'), 1, 15),
    bathrooms: bathrooms == null ? null : bathrooms + (halfBaths * 0.5),
    stories: coerceStoriesValue(extractHtmlBulletValue(html, 'Number of Stories'), { commercial: detailCommercial }),
    roofMaterial: extractHtmlBulletValue(html, 'Roof Material'),
    roofStructure: extractHtmlBulletValue(html, 'Roof Structure'),
    frame: extractHtmlBulletValue(html, 'Frame'),
    exteriorWalls: extractHtmlBulletValue(html, 'Exterior Walls'),
  };
}

function parseCharlottePaoRecord({ address, search, detailHtml, ownership }) {
  const buildingRows = parseHtmlTableRows(findHtmlTableByCaption(detailHtml, 'Building Information'));
  const componentRows = parseHtmlTableRows(findHtmlTableByCaption(detailHtml, 'Building Component Information'));
  const primaryBuilding = pickPrimaryHtmlBuilding(buildingRows, ['A/C Area', 'Area', 'Total Area']);
  const ownershipAttrs = ownership?.attributes || {};
  const situsAddress = search.situsAddress || extractCharlottePairedValue(detailHtml, 'Property Address');
  const cityZip = extractCharlottePairedValue(detailHtml, 'Property City & Zip');
  // search.city/zipCode now come only from the address-search row (situs);
  // the GIS parcel no longer publishes the ownership layer's city/zipcode,
  // which is the owner's MAILING address (live 10-02) — so it is never a
  // fallback here either. The record page's "Property City & Zip" is next.
  const city = search.city || extractCharlotteCity(cityZip) || null;
  const zipCode = search.zipCode || extractAddressZip(cityZip) || null;
  const currentUse = extractCharlottePairedValue(detailHtml, 'Current Use') || ownershipAttrs.description || ownershipAttrs.landuse;
  const source = charlotteRecordUrl(search.parcelId);
  const propertyType = normalizeCountyPropertyType(`${currentUse || ''} ${primaryBuilding.Description || ''}`);
  const commercialSized = isCommercialBuildingType(propertyType);

  const sqftDetailed = coerceFirstBuildingSqftDetailed(
    [primaryBuilding['A/C Area'], primaryBuilding.Area, primaryBuilding['Total Area']],
    commercialSized,
  );

  return {
    squareFootage: sqftDetailed.pricingValue,
    lotSize: coerceCharlotteOwnershipLotSize(ownership),
    yearBuilt: coerceInt(primaryBuilding['Year Built'], 1900, new Date().getFullYear() + 1),
    bedrooms: coerceInt(primaryBuilding.Bedrooms, 1, 15),
    bathrooms: null,
    stories: coerceStoriesValue(primaryBuilding.Floors, { commercial: commercialSized }),
    propertyType,
    constructionMaterial: normalizeCountyConstruction(findCharlotteComponentDescription(componentRows, 'Exterior Walls')),
    roofType: normalizeCountyRoof(findCharlotteComponentDescription(componentRows, 'Roofing')),
    ...countyRoofDetail('charlotte', findCharlottePrimaryRoofing(componentRows, primaryBuilding), null),
    source,
    confidence: 'high',
    county: 'Charlotte',
    formattedAddress: [situsAddress, city, 'FL', zipCode].filter(Boolean).join(', ') || address,
    // The verified situs locality (address-search row, else the record page's
    // "Property City & Zip") for the shaped record — the GIS parcel path has
    // no city/ZIP of its own to pass in.
    _situsCity: city,
    _situsZip: zipCode,
    ...charlottePoolFeatures(detailHtml),
    ...(sqftDetailed.pricingAdjustment
      ? { _actuals: { buildingAreaSqft: sqftDetailed.actualValue, pricingAdjustment: sqftDetailed.pricingAdjustment } }
      : {}),
    // Every Building Information row; A/C Area, Area, and Total Area kept as
    // DISTINCT measurements — they were being read as interchangeable aliases.
    _buildings: buildingRows.map((row) => ({
      description: row.Description || null,
      acAreaSqft: coerceInt(row['A/C Area'], 1, 1000000),
      areaSqft: coerceInt(row.Area, 1, 1000000),
      totalAreaSqft: coerceInt(row['Total Area'], 1, 1000000),
      stories: coerceStoriesValue(row.Floors, { commercial: true }),
      yearBuilt: coerceInt(row['Year Built'], 1900, new Date().getFullYear() + 1),
    })),
  };
}

function pickPrimaryHtmlBuilding(rows, areaFields) {
  const index = pickPrimaryHtmlBuildingIndex(rows, areaFields);
  return index >= 0 ? rows[index] : {};
}

function pickPrimaryHtmlBuildingIndex(rows, areaFields) {
  let bestIndex = -1;
  let bestArea = -1;
  rows.forEach((row, index) => {
    // Sort key only — generous ceiling so a 100k+ sf commercial main
    // building still outranks its accessory rows; the record-level
    // coerceBuildingSqft applies the real type-aware bound afterwards.
    const area = coerceFirstInt(areaFields.map((field) => row[field]), 1, 1000000) || 0;
    if (area > bestArea) {
      bestArea = area;
      bestIndex = index;
    }
  });
  return bestIndex;
}

function findCharlotteComponentDescription(rows, category) {
  const match = rows.find((row) => normalizeCountyCityName(row.Category) === normalizeCountyCityName(category));
  return match?.Description || '';
}

// The roof words of the building the record was priced from, for the
// roof-style evidence only (roofType keeps the parcel's first Roofing row, so
// existing quotes do not move). On a multi-building parcel the component table
// lists every building ("Bld #"): read the primary building's own row, else an
// unnumbered row; a row numbered for another building is never borrowed. With
// no primary Building Number the parcel's first Roofing row stands, as before.
function findCharlottePrimaryRoofing(rows, primaryBuilding) {
  const buildingNumber = String(primaryBuilding?.['Building Number'] ?? '').trim();
  if (!buildingNumber) return findCharlotteComponentDescription(rows, 'Roofing');
  const bld = (row) => String(row['Bld #'] ?? '').trim();
  return findCharlotteComponentDescription(rows.filter((row) => bld(row) === buildingNumber), 'Roofing')
    || findCharlotteComponentDescription(rows.filter((row) => bld(row) === ''), 'Roofing');
}

function coerceCharlotteOwnershipLotSize(ownership) {
  const attrs = ownership?.attributes || {};
  const areaSqMeters = Number(attrs.SHAPE_Area);
  if (!Number.isFinite(areaSqMeters) || areaSqMeters <= 0) return null;

  const latitude = webMercatorGeometryLatitude(ownership?.geometry);
  const correctedSqMeters = latitude == null
    ? areaSqMeters
    : areaSqMeters * (Math.cos(latitude * Math.PI / 180) ** 2);
  return clampLotSqft(Math.round(correctedSqMeters * 10.76391041671));
}

function webMercatorGeometryLatitude(geometry) {
  const rings = Array.isArray(geometry?.rings) ? geometry.rings : [];
  const points = rings.flat().filter((point) => Array.isArray(point) && Number.isFinite(point[1]));
  if (!points.length) return null;
  const avgY = points.reduce((sum, point) => sum + point[1], 0) / points.length;
  const earthRadiusMeters = 6378137;
  return (Math.atan(Math.sinh(avgY / earthRadiusMeters)) * 180) / Math.PI;
}

function parseHillsboroughPaoRecord({ address, search, parcel }) {
  const buildings = (Array.isArray(parcel?.buildings) ? parcel.buildings : [])
    .filter((row) => row && !row.noData);
  const primary = pickPrimaryHillsboroughBuilding(buildings);

  // Land-use description ("SINGLE FAMILY R", "WAREHOUSE") is the primary type
  // signal; the building type row backs it up, and the numeric DOR use code on
  // the building ("01  ") is the conservative last resort.
  const propertyType = normalizeCountyPropertyType(
    `${parcel?.landUse?.description || ''} ${primary?.type?.description || ''}`,
  ) || dorUcPropertyType(primary?.type?.code);
  const commercialSized = isCommercialBuildingType(propertyType);
  // Commercial cards often carry no heated/AC area — fall back to grossArea
  // (under-roof) like the Charlotte/Sarasota parsers do, or the record fails
  // hasCountyPricingCore and a priced building reads as "no sqft source".
  // Residential stays heated-only: grossArea includes garage/porches and
  // would overstate the living area every pricer keys on (codex P2 r2).
  const sqftDetailed = commercialSized
    ? coerceFirstBuildingSqftDetailed([primary?.heatedArea, primary?.grossArea], commercialSized)
    : coerceBuildingSqftDetailed(primary?.heatedArea, commercialSized);
  const source = `${HILLSBOROUGH_PAO_BASE}/propertysearch/#/parcel/basic/${encodeURIComponent(search.parcelId)}`;

  return {
    squareFootage: sqftDetailed.pricingValue,
    lotSize: hillsboroughLotSqft(parcel),
    yearBuilt: coerceInt(primary?.yearBuilt, 1900, new Date().getFullYear() + 1),
    bedrooms: coerceInt(primary?.bedrooms, 1, 15),
    bathrooms: coerceHillsboroughBathrooms(primary?.bathrooms),
    stories: coerceStoriesValue(primary?.stories, { commercial: commercialSized }),
    propertyType,
    constructionMaterial: normalizeCountyConstruction(findHillsboroughConstructionDetail(primary, 'EW')),
    roofType: normalizeCountyRoof(findHillsboroughConstructionDetail(primary, 'RC')),
    source,
    confidence: 'high',
    county: 'Hillsborough',
    formattedAddress: [search.situsAddress, search.city, 'FL'].filter(Boolean).join(', ') || address,
    ...hillsboroughPoolFeatures(parcel?.extraFeatures),
    ...(sqftDetailed.pricingAdjustment
      ? { _actuals: { buildingAreaSqft: sqftDetailed.actualValue, pricingAdjustment: sqftDetailed.pricingAdjustment } }
      : {}),
    // Every building card, raw-labeled — multi-building commercial parcels
    // must not collapse to their largest building (same rule as the other
    // county parsers). Sort-key bounds only; preserved facts, not pricing.
    _buildings: buildings.map((row) => ({
      description: row?.type?.description || null,
      livingAreaSqft: coerceInt(row?.heatedArea, 1, 1000000),
      underRoofSqft: coerceInt(row?.grossArea, 1, 1000000),
      stories: coerceStoriesValue(row?.stories, { commercial: true }),
      yearBuilt: coerceInt(row?.yearBuilt, 1900, new Date().getFullYear() + 1),
    })),
  };
}

function pickPrimaryHillsboroughBuilding(buildings) {
  return [...buildings]
    .sort((a, b) => hillsboroughBuildingArea(b) - hillsboroughBuildingArea(a))[0] || {};
}

function hillsboroughBuildingArea(row) {
  // Sort key only — generous ceiling so a 100k+ sf commercial main building
  // still outranks accessory cards; the record-level coerceBuildingSqft
  // applies the real type-aware bound afterwards.
  return coerceInt(row?.heatedArea, 1, 1000000) || coerceInt(row?.grossArea, 1, 1000000) || 0;
}

// Land lines: 'SF'-family rows ('SF' square feet, 'SE' sq-ft lots with
// effective size) carry the lot in `units`; other row types fall back to
// their `acres` field, and the parcel-level acreage is the last resort. The
// sqft and acres branches never double-count the same row.
function hillsboroughLotSqft(parcel) {
  const rows = Array.isArray(parcel?.landLines) ? parcel.landLines : [];
  let sqft = 0;
  let acres = 0;
  for (const row of rows) {
    const code = String(row?.landType?.code || '').trim().toUpperCase();
    const units = Number(row?.units);
    const rowAcres = Number(row?.acres);
    if ((code === 'SF' || code === 'SE') && Number.isFinite(units) && units > 0) {
      sqft += units;
    } else if (Number.isFinite(rowAcres) && rowAcres > 0) {
      acres += rowAcres;
    }
  }
  if (sqft > 0) return clampLotSqft(Math.round(sqft));
  if (acres > 0) return clampLotSqft(Math.round(acres * SQFT_PER_ACRE));
  const parcelAcreage = Number(parcel?.acreage);
  if (Number.isFinite(parcelAcreage) && parcelAcreage > 0) {
    return clampLotSqft(Math.round(parcelAcreage * SQFT_PER_ACRE));
  }
  return null;
}

// HCPA bathrooms come as decimals with halves ("2.5") — keep the half-bath
// precision the Manatee rooms parser also produces; coerceInt would round it.
function coerceHillsboroughBathrooms(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 20 ? n : null;
}

// constructionInfo rows are element/detail pairs keyed by element code:
// 'EW' exterior wall, 'RC' roof cover.
function findHillsboroughConstructionDetail(building, elementCode) {
  const rows = Array.isArray(building?.constructionInfo) ? building.constructionInfo : [];
  const match = rows.find((row) => String(row?.element?.code || '').trim().toUpperCase() === elementCode);
  return match?.constructionDetail?.description || '';
}

function pickPrimaryManateeBuilding(buildingRows) {
  return [...buildingRows]
    .sort((a, b) => manateeBuildingArea(b) - manateeBuildingArea(a))[0] || {};
}

function manateeBuildingArea(row) {
  // Sort key only — a generous ceiling so a 100k+ sf commercial building
  // still outranks its sheds; the record-level coerceBuildingSqft applies
  // the real type-aware bound afterwards.
  return coerceInt(row?.LivBus, 1, 1000000) || coerceInt(row?.UnRoof, 1, 1000000) || 0;
}

function sumPaoLotSqFootage(landRows) {
  const total = landRows.reduce((sum, row) => sum + (coercePaoSqFootage(row.SqFootage) || 0), 0);
  return total > 0 ? Math.min(total, LOT_SQFT_MAX) : null;
}

function parsePaoRows(table) {
  const cols = Array.isArray(table?.cols) ? table.cols : [];
  const rows = Array.isArray(table?.rows) ? table.rows : [];
  const names = cols.map((col) => normalizePaoColumnTitle(col?.title));
  return rows.map((row) => names.reduce((out, name, index) => {
    if (name) out[name] = cleanPaoCell(row[index]);
    return out;
  }, {}));
}

function normalizePaoColumnTitle(title) {
  const compact = String(title || '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  const aliases = {
    parcelid: 'ParcelId',
    situsaddress: 'SitusAddress',
    postalcity: 'PostalCity',
    sqftlivingarea: 'SqFtLivingArea',
    sqfootage: 'SqFootage',
    yrblt: 'Yrblt',
    livbus: 'LivBus',
    constextwall: 'Const/ExtWall',
    roofmaterial: 'RoofMaterial',
    rooftype: 'RoofType',
  };
  return aliases[compact] || String(title || '').trim();
}

function findPaoColumnIndex(cols, titles) {
  const normalizedTitles = titles.map((title) => normalizePaoColumnTitle(title).toLowerCase());
  return cols.findIndex((col) => normalizedTitles.includes(normalizePaoColumnTitle(col?.title).toLowerCase()));
}

function cleanPaoCell(value) {
  if (value == null) return '';
  return String(value).replace(/^;+|;+$/g, '').replace(/;/g, '; ').replace(/\s+/g, ' ').trim();
}

// Delimited situs cell → one entry per address. Single-situs cells yield the
// same one-element result cleanPaoCell would have produced.
function splitPaoSitusCell(value) {
  if (value == null) return [];
  return String(value)
    .split(';')
    .map((piece) => piece.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function findHtmlTableById(html, id) {
  const re = new RegExp(`<table\\b(?=[^>]*\\bid=["']${escapeRegex(id)}["'])[^>]*>[\\s\\S]*?<\\/table>`, 'i');
  return String(html || '').match(re)?.[0] || '';
}

// First <table> after a heading containing the given text — for grids that
// carry neither an id nor a caption (Sarasota's Extra Features section is an
// <span class="h2"> heading followed by a bare <table class="grid">).
function findHtmlTableAfterHeading(html, heading) {
  const source = String(html || '');
  const headingMatch = source.match(new RegExp(`>\\s*${escapeRegex(heading)}\\s*<`, 'i'));
  if (!headingMatch) return '';
  return source.slice(headingMatch.index).match(/<table\b[\s\S]*?<\/table>/i)?.[0] || '';
}

function findHtmlTableByCaption(html, caption) {
  const tables = String(html || '').match(/<table\b[\s\S]*?<\/table>/gi) || [];
  const target = normalizeCountyCityName(caption);
  return tables.find((table) => {
    const tableCaption = cleanHtmlText(table.match(/<caption\b[^>]*>([\s\S]*?)<\/caption>/i)?.[1]);
    return normalizeCountyCityName(tableCaption) === target;
  }) || '';
}

function parseHtmlTableRows(tableHtml) {
  if (!tableHtml) return [];
  const rowHtml = String(tableHtml).match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
  const headerRow = rowHtml.find((row) => /<th\b/i.test(row)) || '';
  const headers = parseHtmlCells(headerRow).map(cleanHtmlText);
  if (!headers.length) return [];

  return rowHtml
    .filter((row) => /<td\b/i.test(row))
    .map((row) => {
      const cells = parseHtmlCells(row);
      return cells.reduce((out, cell, index) => {
        const header = headers[index];
        if (!header) return out;
        out[header] = cleanHtmlText(cell);
        const href = cell.match(/<a\b[^>]*href=["']([^"']+)["']/i)?.[1];
        if (href) out[`${header}Href`] = decodeHtmlEntities(href);
        return out;
      }, {});
    });
}

function parseHtmlCells(rowHtml) {
  const cells = [];
  const re = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
  let match;
  while ((match = re.exec(String(rowHtml || '')))) cells.push(match[1]);
  return cells;
}

function extractHtmlStrongLabelValue(html, label) {
  const re = new RegExp(`<strong>\\s*${escapeRegex(label)}\\s*:\\s*<\\/strong>\\s*([\\s\\S]*?)<\\/li>`, 'i');
  return cleanHtmlText(String(html || '').match(re)?.[1]);
}

function extractHtmlBulletValue(html, label) {
  const re = new RegExp(`<li>\\s*${escapeRegex(label)}\\s*:\\s*(?:<span>)?([\\s\\S]*?)(?:<\\/span>)?\\s*<\\/li>`, 'i');
  return cleanHtmlText(String(html || '').match(re)?.[1]);
}

function extractCharlottePairedValue(html, label) {
  const re = new RegExp(`<strong>\\s*(?:<a\\b[^>]*>)?\\s*${escapeRegex(label)}\\s*:\\s*(?:<\\/a>)?\\s*(?:&nbsp;)?\\s*<\\/strong>\\s*<\\/div>\\s*<div\\b[^>]*>([\\s\\S]*?)<\\/div>`, 'i');
  return cleanHtmlText(String(html || '').match(re)?.[1]);
}

function extractCharlotteCity(value) {
  return normalizeCountyCityName(String(value || '').replace(/\b\d{5}(?:-\d{4})?\b.*$/i, ''));
}

function extractSarasotaBuildingLinks(html) {
  const table = findHtmlTableById(html, 'Buildings');
  const links = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = re.exec(table))) {
    links.push({
      href: decodeHtmlEntities(match[1]),
      text: cleanHtmlText(match[2]),
    });
  }
  return links;
}

function pickSarasotaPrimaryBuildingLink(html) {
  const buildingRows = parseHtmlTableRows(findHtmlTableById(html, 'Buildings'));
  const primaryIndex = pickPrimaryHtmlBuildingIndex(buildingRows, ['Living Area', 'Gross Area']);
  const primaryBuilding = primaryIndex >= 0 ? buildingRows[primaryIndex] : null;
  const primaryHrefKey = primaryBuilding && Object.keys(primaryBuilding).find((key) => key.endsWith('Href'));
  if (primaryHrefKey) {
    const textKey = primaryHrefKey.replace(/Href$/, '');
    return {
      href: primaryBuilding[primaryHrefKey],
      text: primaryBuilding[textKey] || '',
    };
  }

  const links = extractSarasotaBuildingLinks(html);
  return links[primaryIndex] || links[0] || null;
}

function cleanHtmlText(value) {
  return decodeHtmlEntities(String(value ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function decodeHtmlEntities(value) {
  return String(value ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveCountyUrl(base, href) {
  return new URL(href, base).toString();
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseManateeRooms(value) {
  const parts = String(value || '').split('/').map((part) => Number(part));
  const bedrooms = Number.isFinite(parts[0]) && parts[0] > 0 ? Math.round(parts[0]) : null;
  const fullBaths = Number.isFinite(parts[1]) ? parts[1] : null;
  const halfBaths = Number.isFinite(parts[2]) ? parts[2] : 0;
  return {
    bedrooms,
    bathrooms: fullBaths == null ? null : fullBaths + (halfBaths * 0.5),
  };
}

function normalizeManateePropertyType(type, classification) {
  return normalizeCountyPropertyType(`${type || ''} ${classification || ''}`);
}

function normalizeCountyPropertyType(value) {
  const text = String(value || '').toUpperCase();
  if (/HOA|COMMON\s+AREA/.test(text)) return 'HOA Common Area';
  if (/MEDICAL/.test(text)) return 'Medical Office';
  if (/OFFICE/.test(text)) return 'Office';
  if (/RETAIL/.test(text)) return 'Retail';
  if (/WAREHOUSE/.test(text)) return 'Warehouse';
  if (/RESTAURANT/.test(text)) return 'Restaurant';
  if (/SCHOOL/.test(text)) return 'School';
  if (/INDUSTRIAL/.test(text)) return 'Industrial';
  if (/GOVERNMENT|MUNICIPAL/.test(text)) return 'Government Municipal';
  if (/\bCOM\b|\bCOMMERCIAL\b/.test(text)) return 'Commercial';
  if (/TOWN\s*HOME|TOWN\s*HOUSE|TOWNHOUSE/.test(text)) return 'Townhome';
  if (/DUPLEX/.test(text)) return 'Duplex';
  if (/APT|APARTMENT/.test(text)) return 'Apartment';
  if (/CONDO|CONDOMINIUM/.test(text)) return 'Condo';
  if (/MULTI|TRIPLEX|QUADPLEX|FOURPLEX/.test(text)) return 'Multifamily';
  if (/SINGLE\s+FAMILY|RES|RESIDENTIAL/.test(text)) return 'Single Family';
  return null;
}

function normalizeManateeConstruction(value) {
  return normalizeCountyConstruction(value);
}

// County exterior-wall codes go through the shared county reader (pricing-engine/structural-facts.js): "steel frame" is metal,
// never wood frame, wood + masonry is mixed, and an appraiser's code reads in full (it names what the wall is).
function normalizeCountyConstruction(value) {
  return readCountyConstruction(value);
}

function normalizeManateeRoof(material, type) {
  return normalizeCountyRoof(`${material || ''} ${type || ''}`) || String(material || type || '').trim() || null;
}

function normalizeCountyRoof(value) {
  const raw = String(value || '').trim();
  const text = raw.toUpperCase();
  if (/TILE|CLAY|BARREL/.test(text)) return 'TILE';
  if (/SHINGLE|SHINGLES|COMP|ASPHALT/.test(text)) return 'SHINGLE';
  if (/METAL|STEEL|TIN/.test(text)) return 'METAL';
  if (/FLAT|BUILT|TPO|MEMBRANE/.test(text)) return 'FLAT';
  return raw || null;
}

// The county's own roof words, kept beside the collapsed roofType (which
// folds TILE|CLAY|BARREL into 'TILE' for every existing consumer). Evidence
// only: nothing prices off these yet. Each field is tested on its own so a
// material of "CONCRETE" and a structure of "FLAT" never read as flat tile.
const BARREL_ROOF_WORDS = /BARREL|\bS[- ]TILE\b|SPANISH|MISSION/;
const FLAT_TILE_ROOF_WORDS = /FLAT[\s-]*TILE|CONCRETE[\s-]*FLAT/;

function roofStyleHintFromWords(...words) {
  const texts = words.map((w) => String(w || '').toUpperCase());
  const anyMatch = (re) => texts.some((t) => re.test(t));
  if (anyMatch(BARREL_ROOF_WORDS)) return 'barrel_tile';
  if (anyMatch(FLAT_TILE_ROOF_WORDS)) return 'flat_tile';
  if (anyMatch(/CLAY/)) return 'clay_tile';
  return null;
}

// The two roof-evidence fields of a record, or {} when it has none.
function countyRoofWordsOf(record) {
  if (!record?.countyRoofRaw) return {};
  return { countyRoofRaw: record.countyRoofRaw, roofStyleHint: record.roofStyleHint ?? null };
}

function countyRoofDetail(source, material, structure) {
  const clean = (v) => String(v || '').trim() || null;
  const words = { material: clean(material), structure: clean(structure) };
  if (!words.material && !words.structure) return {};
  return {
    countyRoofRaw: { ...words, source },
    roofStyleHint: roofStyleHintFromWords(words.material, words.structure),
  };
}

function countCriticalPropertyFields(record) {
  return [record?.squareFootage, record?.lotSize, record?.stories, record?.propertyType].filter(Boolean).length;
}

// Property types with no individually assigned lot BY DESIGN — a condo/
// apartment unit's missing lot is a resolved fact, not incomplete data.
// Requiring lotSize for these sent complete county records into the
// aggressive AI search, which then "found" the development's master parcel
// and published it as the unit's lot.
// 'Multifamily' is deliberately ABSENT: it is also the normalization for
// whole-property triplexes/quadplexes (normalizeCountyPropertyType), which
// are owned fee-simple parcels whose lot the fallback must still fetch.
const NO_PRIVATE_LOT_PROPERTY_TYPES = new Set(['Condo', 'Apartment', 'HOA Common Area']);

function hasCountyPricingCore(record) {
  if (!record?.squareFootage || !record?.propertyType) return false;
  if (NO_PRIVATE_LOT_PROPERTY_TYPES.has(String(record.propertyType))) return true;
  return !!record.lotSize;
}

function buildPropertyPrompt(address) {
  return `I need a complete property record for the property at this address. Find the missing facts via web search.

Address: ${address}

Search aggressively, in this order:

1. PRIMARY listing sites — zillow.com, redfin.com, homes.com, realtor.com, trulia.com. Most listings show every fact in the Facts & Features / Home Highlights section.
2. Secondary aggregators — compass.com, era.com, liveinswflorida.com, villageshomefinder.com, bradentonhomelocator.com.
3. County property appraisers — manateepao.gov (Manatee), sc-pa.com (Sarasota), ccappraiser.com (Charlotte), hcpafl.org (Hillsborough). Authoritative for tax records, sqft, year built, lot size, construction.
4. Builder floorplan catalogs (when subdivision identifies a builder) — drhorton.com, pulte.com, lennar.com, mihomes.com, taylormorrison.com, mattamyhomes.com, neal-communities.com, kbhome.com, davidweekleyhomes.com, meritagehomes.com, ryanhomes.com, richmond-american.com, homesbywestbay.com.
5. Permits — buildzoom.com sometimes has stories + sqft from building permits.

Output rules:
- Garage square footage is NOT counted as living area, AND not counted as a story.
- "stories" = number of floors above grade (1, 2, 3, 4).
- "lotSize" is a CRITICAL pricing field for detached homes. If the first listing says N/A or omits the lot, search the exact address again with "lot size square feet", "Lot Size Square Feet", "acre lot", and the county property appraiser before leaving it null.
- EXCEPTION — condominium and apartment units usually have NO individually assigned lot. If the property is a condo/apartment unit and listings show lot N/A, output null and STOP searching for a lot. NEVER report the condominium development's or association's master parcel as the unit's lot.
- "lotSize" MUST be in square feet. If the exact-property source shows the lot in acres (e.g. "0.25 acres"), CONVERT to square feet by multiplying acres × 43560 before outputting. Example: "0.25 acres" → 10890.
- Do NOT borrow lot size from a nearby home, comparable, neighborhood median, or builder community page unless it is explicitly for the exact address.
- Report the TRUE lot size even when it is very large — never round it down to a cap. Pricing bounds are applied downstream; the record must carry the real number.
- Commercial/industrial properties: also search loopnet.com, crexi.com, and commercialcafe.com listings. "squareFootage" is the building square footage (these run larger than homes — report the true figure). When the address includes a unit/suite number, prefer THAT unit's square footage from the leasing listing over the whole building's.
- "constructionMaterial" must be one of: "CBS" (concrete block / stucco), "WOOD_FRAME", "BRICK", "METAL", or null.
- "propertyType" must be one of: "Single Family", "Townhome", "Condo", "Duplex", "Commercial", "Office", "Retail", "Warehouse", "Restaurant", "Medical Office", "School", "Industrial", "Multifamily", "Apartment", "HOA Common Area", or null.
- "unitCount" = the TOTAL number of dwelling/commercial units the record's parcel or building holds. 1 for a single-family home OR for one condo/apartment unit's own record; the building/complex total ONLY when the record describes the whole building or complex (an apartment community page, a whole-building listing). null when unknown — do NOT guess.
- The "source" URL must be the exact property page, parcel page, permit page, or builder floorplan/community page used for the facts.
- Do NOT use generic city/category pages such as apartment directories, short-term-rental lists, or broad "homes for sale in city" pages as the source.
- Use null for any field you can't verify — DO NOT guess. A null is more useful than a wrong number.

Respond with ONLY a JSON object — no preamble, no explanation, no markdown fences:
{
  "squareFootage": <int 500-15000 for residential; for a commercial/industrial building output the TRUE building square footage even above 200000; or null>,
  "lotSize": <int in SQUARE FEET for the exact property, the TRUE size (convert from acres if needed; do not cap); null for condo/apartment units with no individual lot>,
  "yearBuilt": <int 1900-2026 or null>,
  "bedrooms": <int 1-15 or null>,
  "bathrooms": <number 0.5-15 or null>,
  "stories": <int 1-4 or null>,
  "propertyType": <string or null>,
  "unitCount": <int 1-2000 or null>,
  "constructionMaterial": <string or null>,
  "source": "<URL of primary source>",
  "confidence": "high" | "medium" | "low"
}

- "high" = two independent sources agree, or one authoritative source (county records) is unambiguous.
- "medium" = a single listing or builder floorplan match.
- "low" = inference from neighborhood / builder typical floorplans.`;
}

function parsePropertyJSON(text) {
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[0]);
    const parsedType = normalizeLookupPropertyType(raw.propertyType);
    // Detailed coercion so an AI-reported 270k warehouse (the prompt now
    // asks for TRUE figures) keeps its actual alongside the pricing clamp
    // instead of being silently persisted as 200k.
    const sqftDetailed = coerceFirstBuildingSqftDetailed([
      raw.squareFootage,
      raw.square_footage,
      raw.homeSqFt,
      raw.home_sqft,
      raw.livingArea,
      raw.living_area,
      raw.livingAreaSqFt,
      raw.living_area_sqft,
      raw.sqft,
    ], isCommercialBuildingType(parsedType));
    const lotSize = coerceParsedLotSize(raw);
    const actualLot = uncappedParsedLotSqft(raw);
    const actuals = {
      ...(sqftDetailed.pricingAdjustment ? { buildingAreaSqft: sqftDetailed.actualValue, pricingAdjustment: sqftDetailed.pricingAdjustment } : {}),
      // The capped legacy lotSize (or an oversized value the legacy chain
      // discarded entirely) must not erase the true parcel size.
      ...(actualLot && actualLot > (lotSize || 0) && (lotSize == null || lotSize >= LOT_SQFT_MAX)
        ? { lotSqft: actualLot } : {}),
    };
    const out = {
      squareFootage: sqftDetailed.pricingValue,
      lotSize,
      ...(Object.keys(actuals).length ? { _actuals: actuals } : {}),
      yearBuilt: coerceInt(raw.yearBuilt, 1900, new Date().getFullYear() + 1),
      bedrooms: coerceInt(raw.bedrooms, 1, 15),
      bathrooms: coerceFloat(raw.bathrooms, 0.5, 15),
      stories: coerceInt(raw.stories, 1, 4),
      propertyType: parsedType,
      // Total units on the record's parcel/building (estimator-engine audit
      // 2026-08-30 follow-up: the AI path hardcoded 1, blinding every
      // downstream multi-unit signal). Bounded like the parcel-layer count.
      unitCount: coerceStrictInt(raw.unitCount ?? raw.unit_count ?? raw.numberOfUnits, 1, 2000),
      constructionMaterial: coerceEnum(raw.constructionMaterial, ['CBS', 'WOOD_FRAME', 'BRICK', 'METAL']),
      source: typeof raw.source === 'string' ? raw.source : null,
      confidence: typeof raw.confidence === 'string' ? raw.confidence.toLowerCase() : null,
    };
    return out;
  } catch {
    return null;
  }
}

function coerceInt(raw, min, max) {
  if (raw == null) return null;
  const n = Number(String(raw).replace(/[^\d.]/g, ''));
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

// Strict integer parse for counts that DRIVE classification (unitCount):
// coerceInt strips non-digits, so a model's "4-8" becomes 48 and "1 to 8"
// becomes 18 — a malformed range would read as a large authoritative-looking
// count (codex P2). Accepts an integer-valued number or a bare digit string
// (optionally suffixed "unit"/"units"); ranges, fractions, and anything else
// parse to null = unknown.
function coerceStrictInt(raw, min, max) {
  if (raw == null) return null;
  let n;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw)) return null;
    n = raw;
  } else if (typeof raw === 'string') {
    const m = raw.trim().match(/^(\d{1,6})(?:\s*units?)?$/i);
    if (!m) return null;
    n = Number(m[1]);
  } else {
    return null;
  }
  if (n < min || n > max) return null;
  return n;
}

function coerceFirstInt(values, min, max) {
  for (const value of values) {
    const parsed = coerceInt(value, min, max);
    if (parsed != null) return parsed;
  }
  return null;
}

const SQFT_PER_ACRE = 43560;
const LOT_SQFT_MIN = 1000;
const LOT_SQFT_MAX = 200_000;

function coercePaoSqFootage(raw) {
  if (raw == null || raw === '') return null;
  const value = typeof raw === 'number' ? raw : parseFirstLotNumber(String(raw));
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(Math.round(value), LOT_SQFT_MAX);
}

// Uncapped (typo-guarded) read of the AI-reported lot for _actuals
// preservation — handles the well-formed shapes the prompt requests
// (numeric sqft, sqft-keyed objects, acre keys/labels). Exotic shapes fall
// back to null and the fact simply stays at the legacy cap.
const LOT_FACT_SQFT_MAX = 10_000_000; // ≈230 acres — typo guard, not a pricing bound

function uncappedParsedLotSqft(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inFactRange = (n) => (Number.isFinite(n) && n >= LOT_SQFT_MIN && n <= LOT_FACT_SQFT_MAX ? Math.round(n) : null);
  const candidates = [
    raw.lotSize, raw.lot_size, raw.lotSqFt, raw.lot_sqft, raw.lotSizeSqFt, raw.lot_size_sqft,
    raw.lotSquareFeet, raw.lot_square_feet, raw.lotAreaSqFt, raw.lot_area_sqft, raw.lotArea, raw.lot_area, raw.lot,
  ];
  for (const candidate of candidates) {
    if (candidate == null) continue;
    if (typeof candidate === 'object' && !Array.isArray(candidate)) {
      const sqft = inFactRange(Number(candidate.squareFeet ?? candidate.square_feet ?? candidate.sqft
        ?? candidate.sqFt ?? candidate.sq_ft ?? candidate.valueSqft ?? candidate.value_sqft
        ?? candidate.areaSqft ?? candidate.area_sqft));
      if (sqft) return sqft;
      const acres = Number(candidate.acres ?? candidate.acreage);
      if (Number.isFinite(acres) && acres > 0) {
        const converted = inFactRange(acres * SQFT_PER_ACRE);
        if (converted) return converted;
      }
      continue;
    }
    if (typeof candidate === 'number') {
      const sqft = inFactRange(candidate);
      if (sqft) return sqft;
      continue;
    }
    const str = String(candidate);
    const isAcres = /\bacres?\b/i.test(str);
    const value = parseFirstLotNumber(str);
    if (!Number.isFinite(value) || value <= 0) continue;
    const sqft = inFactRange(isAcres ? value * SQFT_PER_ACRE : value);
    if (sqft) return sqft;
  }
  const acreKeys = [raw.lotSizeAcres, raw.lot_size_acres, raw.lotAcres, raw.lot_acres, raw.acreage, raw.acres];
  for (const candidate of acreKeys) {
    const acres = Number(candidate);
    if (Number.isFinite(acres) && acres > 0) {
      const converted = inFactRange(acres * SQFT_PER_ACRE);
      if (converted) return converted;
    }
  }
  return null;
}

function coerceParsedLotSize(raw) {
  if (!raw || typeof raw !== 'object') return coerceLotSize(raw);

  const lotCandidates = [
    raw.lotSize,
    raw.lot_size,
    raw.lotArea,
    raw.lot_area,
    raw.lot,
  ];
  for (const candidate of lotCandidates) {
    const structuredLotSize = coerceStructuredLotSize(candidate);
    if (structuredLotSize != null) return structuredLotSize;
  }

  const lotSqftCandidates = [
    raw.lotSize,
    raw.lot_size,
    raw.lotSqFt,
    raw.lot_sqft,
    raw.lotSizeSqFt,
    raw.lot_size_sqft,
    raw.lotSquareFeet,
    raw.lot_square_feet,
    raw.lotAreaSqFt,
    raw.lot_area_sqft,
    raw.lotAreaSquareFeet,
    raw.lot_area_square_feet,
    raw.lotArea,
    raw.lot_area,
    raw.lot,
  ];
  for (const candidate of lotSqftCandidates) {
    const lotSqft = coerceLotSize(candidate);
    if (lotSqft != null) return lotSqft;
  }

  const lotAcreCandidates = [
    raw.lotSizeAcres,
    raw.lot_size_acres,
    raw.lotAcres,
    raw.lot_acres,
    raw.lotAreaAcres,
    raw.lot_area_acres,
    raw.acres,
  ];
  for (const candidate of lotAcreCandidates) {
    if (candidate == null || candidate === '') continue;
    const lotAcres = coerceLotSize(`${candidate} acres`);
    if (lotAcres != null) return lotAcres;
  }

  return null;
}

function coerceStructuredLotSize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const sqftCandidates = [
    raw.squareFeet,
    raw.square_feet,
    raw.sqft,
    raw.sqFt,
    raw.sq_ft,
    raw.valueSqft,
    raw.value_sqft,
    raw.areaSqft,
    raw.area_sqft,
  ];
  for (const candidate of sqftCandidates) {
    const sqftValue = coerceLotSize(candidate);
    if (sqftValue != null) return sqftValue;
  }

  const acreCandidates = [raw.acres, raw.valueAcres, raw.value_acres, raw.areaAcres, raw.area_acres];
  for (const candidate of acreCandidates) {
    if (candidate == null || candidate === '') continue;
    const acresValue = coerceLotSize(`${candidate} acres`);
    if (acresValue != null) return acresValue;
  }

  const unit = String(raw.unit || raw.units || raw.uom || '').toLowerCase();
  const valueCandidates = [raw.value, raw.amount, raw.size, raw.area];
  for (const candidate of valueCandidates) {
    if (candidate == null || candidate === '') continue;
    if (/\bacre/.test(unit)) {
      const acresValue = coerceLotSize(`${candidate} acres`);
      if (acresValue != null) return acresValue;
    }
    if (/\bsq\.?\s*ft\b|\bsqft\b|\bsf\b|square\s*feet/.test(unit)) {
      const sqftValue = coerceLotSize(`${candidate} sqft`);
      if (sqftValue != null) return sqftValue;
    }
  }
  return null;
}

// Lot sizes show up two ways in source data: square feet ("8,712 sqft Lot")
// or acres ("5.99 Acres Lot", "1/2 acre"). The pricing engine always wants
// square feet, so we normalize here.
//   - Strings with "acre" → first number is acres, multiply by 43560.
//   - Strings with "sqft" / "sq ft" → first number is sqft.
//   - Bare numbers: small (< LOT_SQFT_MIN) are treated as acres only when
//     conversion stays within the public quote cap; larger ambiguous values
//     remain null.
//   - Verified values above the public quote max are capped, not discarded.
//   - Strings with BOTH "acre" and "sqft" (e.g. "0.5 acres (21,780 sqft)")
//     are accepted only when the unit-qualified values agree.
function coerceLotSize(raw) {
  if (raw == null) return null;

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const sqft = coerceUnqualifiedLotSqft(raw);
    return sqft == null ? null : clampLotSqft(Math.round(sqft));
  }

  const str = String(raw).toLowerCase();
  const hasAcre = /\bacre/.test(str);
  const hasSqft = /\bsq\.?\s*ft\b|\bsqft\b|\bsquare\s*feet\b/.test(str);
  if (hasAcre && hasSqft) {
    return coerceDualUnitLotSize(str);
  }

  const value = parseFirstLotNumber(str);
  if (value == null || value <= 0) return null;

  let sqft;
  if (hasAcre) sqft = value * SQFT_PER_ACRE;
  else if (hasSqft) sqft = value;
  else sqft = coerceUnqualifiedLotSqft(value);
  if (sqft == null) return null;

  const rounded = Math.round(sqft);
  return clampLotSqft(rounded);
}

function coerceUnqualifiedLotSqft(value) {
  if (value < LOT_SQFT_MIN) {
    const converted = value * SQFT_PER_ACRE;
    return converted <= LOT_SQFT_MAX ? converted : null;
  }
  return value;
}

function clampLotSqft(n) {
  if (!Number.isFinite(n) || n < LOT_SQFT_MIN) return null;
  return Math.min(n, LOT_SQFT_MAX);
}

function coerceDualUnitLotSize(str) {
  const acres = parseUnitQualifiedLotNumber(str, /acres?\b/);
  const sqft = parseUnitQualifiedLotNumber(str, /sq\.?\s*ft\b|sqft\b|square\s*feet\b/);

  const acreSqft = acres == null ? null : Math.round(acres * SQFT_PER_ACRE);
  const roundedSqft = sqft == null ? null : Math.round(sqft);

  if (acreSqft != null && roundedSqft != null) {
    if (!lotValuesAgree(acreSqft, roundedSqft)) return null;
    return clampLotSqft(roundedSqft);
  }

  const candidate = roundedSqft ?? acreSqft;
  return candidate != null ? clampLotSqft(candidate) : null;
}

function lotValuesAgree(a, b) {
  const tolerance = Math.max(250, Math.round(Math.max(a, b) * 0.02));
  return Math.abs(a - b) <= tolerance;
}

function parseUnitQualifiedLotNumber(str, unitPattern) {
  const numberPattern = String.raw`(\d+\s+\d+\/\d+|\d+\/\d+|\d[\d,]*(?:\.\d+)?)`;
  const re = new RegExp(`${numberPattern}\\s*-?\\s*(?:${unitPattern.source})`, 'i');
  const match = str.match(re);
  return match ? parseFirstLotNumber(match[1]) : null;
}

// Pull the FIRST numeric value out of a lot-size string. Supports mixed
// numbers ("1 1/2"), simple fractions ("1/2"), decimals ("5.99"), and
// comma-grouped integers ("21,780"). We deliberately do NOT strip all
// non-digit characters — that would merge "0.5 acres (21,780)" into a
// single bogus number, or turn "1/2" into "12".
function parseFirstLotNumber(str) {
  const mixed = str.match(/(\d+)\s+(\d+)\/(\d+)/);
  if (mixed) {
    const whole = Number(mixed[1]);
    const num = Number(mixed[2]);
    const den = Number(mixed[3]);
    if (Number.isFinite(whole) && Number.isFinite(num) && den > 0) {
      return whole + num / den;
    }
  }
  const frac = str.match(/(\d+)\/(\d+)/);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    if (Number.isFinite(num) && den > 0) return num / den;
  }
  const decimal = str.match(/\d[\d,]*(?:\.\d+)?/);
  if (decimal) {
    const n = Number(decimal[0].replace(/,/g, ''));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function coerceFloat(raw, min, max) {
  if (raw == null) return null;
  const n = Number(String(raw).replace(/[^\d.]/g, ''));
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function coerceEnum(raw, allowed) {
  if (typeof raw !== 'string') return null;
  return allowed.includes(raw) ? raw : null;
}

function normalizeLookupPropertyType(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const key = text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!key) return null;

  if (/(restaurant|food_service)/.test(key)) return 'Restaurant';
  if (/(medical|clinic)/.test(key)) return 'Medical Office';
  if (/(school|daycare)/.test(key)) return 'School';
  if (/(warehouse)/.test(key)) return 'Warehouse';
  if (/(industrial)/.test(key)) return 'Industrial';
  if (/(government|municipal)/.test(key)) return 'Government Municipal';
  // Retail before office — a "Retail Store"/"Storefront" must stay Retail
  // (it was silently normalized to Office, which mislabels the risk profile).
  if (/(retail|storefront|shop)/.test(key)) return 'Retail';
  if (/(office|business|plaza)/.test(key)) return 'Office';
  if (/(apartment|apartments|multi_family|multifamily)/.test(key)) return 'Multifamily';
  if (/(hoa_common|common_area)/.test(key)) return 'HOA Common Area';
  if (/(commercial)/.test(key)) {
    return 'Commercial';
  }
  if (/(townhome|town_home|townhouse)/.test(key)) return 'Townhome';
  if (/duplex/.test(key)) return 'Duplex';
  if (/(condo|condominium)/.test(key)) return 'Condo';
  if (/(single_family|single|house|home|residential)/.test(key)) return 'Single Family';
  return coerceEnum(text, [
    'Single Family',
    'Townhome',
    'Condo',
    'Duplex',
    'Commercial',
    'Office',
    'Retail',
    'Warehouse',
    'Restaurant',
    'Medical Office',
    'School',
    'Industrial',
    'Multifamily',
    'Apartment',
    'HOA Common Area',
  ]);
}

// The names of the facts a provider returned, for its success log line.
// Names only: no value and no address goes to the log.
function factFieldNames(parsed) {
  return Object.keys(parsed).filter((k) => parsed[k] != null && k !== 'source' && k !== 'confidence');
}

// A provider's confidence, for a log line: one of the three labels the
// prompt asks for, else null. The parsed value is the provider's own string
// (lowercased), so anything else could carry text about the property.
function confidenceLabel(parsed) {
  return ['high', 'medium', 'low'].includes(parsed?.confidence) ? parsed.confidence : null;
}

function hasAnyPropertyFact(parsed) {
  // A multi-unit count is a usable fact on its own — it is the one signal
  // the multi-unit site-quote guard needs, and a provider may verify only
  // it (codex P2). A bare 1 is NOT: it is indistinguishable from the
  // truthy-1 seed and would shape an otherwise-empty record.
  const multiUnit = Number(parsed?.unitCount) > 1;
  return !!(parsed?.squareFootage || parsed?.lotSize || parsed?.yearBuilt
    || parsed?.bedrooms || parsed?.bathrooms || parsed?.stories || parsed?.propertyType
    || multiUnit);
}

// Reshape AI output to match the normalized property-record shape
// buildEnrichedProfile expects. Most fields are 1:1; we leave anything we don't
// have as the existing default (0 / null / '') so the orchestrator behaves the
// same as it would with a sparse public-record response.
function shapeAsPropertyRecord(p, address, provider = 'ai') {
  const sourceMeta = propertySourceEvidence(p.source, provider);
  const evidence = buildRecordEvidence(p, provider, sourceMeta);
  const sourceKind = DIRECT_PROPERTY_RECORD_PROVIDERS.has(provider) ? 'county' : 'ai';
  return {
    // Uncapped facts and per-building rows survive the record shape — the
    // legacy fields stay pricing-bounded, but the record must not lose the
    // actual measurements.
    ...(p._actuals ? { _actuals: p._actuals } : {}),
    ...(Array.isArray(p._buildings) && p._buildings.length ? { _buildings: p._buildings } : {}),
    ...countyRoofWordsOf(p),
    formattedAddress: p.formattedAddress || address,
    addressLine1: '',
    city: '',
    state: '',
    zipCode: '',
    county: p.county || '',
    latitude: null,
    longitude: null,
    propertyType: p.propertyType || '',
    squareFootage: p.squareFootage || 0,
    lotSize: p.lotSize || 0,
    yearBuilt: p.yearBuilt || null,
    bedrooms: p.bedrooms || 0,
    bathrooms: p.bathrooms || 0,
    stories: p.stories || null,
    constructionMaterial: p.constructionMaterial || 'UNKNOWN',
    foundationType: p.foundationType || 'UNKNOWN',
    roofType: p.roofType || 'UNKNOWN',
    garageType: '',
    garageSpaces: 0,
    coolingType: '',
    heatingType: '',
    // Tri-state: county parsers set true/false from the assessed
    // extra-features roll; null = no signal (AI web records never set it).
    hasPool: p.hasPool ?? null,
    poolAreaSqft: p.poolAreaSqft || null,
    poolCageSqft: p.poolCageSqft || null,
    hasSpa: p.hasSpa ?? null,
    // Tri-state like hasPool: number (possibly 0) only when a county
    // features table was parsed; null = no signal.
    imperviousAreaSf: p.imperviousAreaSf ?? null,
    // Pool-family (pool/spa/deck/patio) subset of the impervious total —
    // nets the screen cage out of the turf ceiling. Null on records shaped
    // before this field existed; consumers must treat null as "don't net"
    // (subtracting the full cage against an old record over-subtracts).
    poolImperviousSf: p.poolImperviousSf ?? null,
    hasDetachedGarage: p.hasDetachedGarage ?? null,
    detachedGarageSqft: p.detachedGarageSqft || null,
    hasDock: p.hasDock ?? null,
    // A parsed unit count rides in with evidence (PROPERTY_EVIDENCE_FIELDS);
    // absent one, the historical truthy-1 seed stands — consumers treat an
    // evidence-less 1 as "no multi-unit signal", never as an attest.
    unitCount: coerceStrictInt(p.unitCount, 1, 2000) || 1,
    ownerType: null,
    ownerNames: [],
    lastSaleDate: null,
    lastSalePrice: null,
    saleHistory: [],
    taxAssessments: {},
    propertyTaxes: {},
    hoaFee: null,
    zoning: '',
    _rawFeatures: {},
    _raw: {
      _source: sourceKind,
      _provider: provider,
      _confidence: p.confidence,
      _sourceUrl: p.source,
      _sourceType: sourceMeta.type,
      _sourceQuality: sourceMeta.weight,
    },
    _source: sourceKind,
    _provider: provider,
    _aiConfidence: p.confidence,
    _aiSourceUrl: p.source,
    _aiSourceType: sourceMeta.type,
    _aiSourceQuality: sourceMeta.weight,
    _aiSources: p.source ? [{ provider, url: p.source, sourceType: sourceMeta.type, sourceQuality: sourceMeta.weight }] : [],
    _fieldEvidence: evidence,
  };
}

function mergePropertyRecords(records, address) {
  const sorted = [...records].sort((a, b) => evidenceBaseScore(b) - evidenceBaseScore(a));
  const merged = { ...sorted[0], formattedAddress: sorted[0].formattedAddress || address };
  const mergedFieldEvidence = {};

  for (const field of PROPERTY_EVIDENCE_FIELDS) {
    // Source AUTHORITY first, blended score only as the tiebreaker — model
    // confidence describes extraction certainty and must never let a
    // high-confidence listing outrank (or tie) a county record.
    const candidates = sorted
      .map((record) => fieldEvidenceFromRecord(record, field))
      .filter(Boolean)
      .sort((a, b) => (b.sourceQuality - a.sourceQuality) || (b.score - a.score));

    if (!candidates.length) continue;

    const winner = candidates[0];
    if (!isMissingPropertyValue(winner.value)) {
      merged[field] = winner.value;
    }
    // propertyType is first in PROPERTY_EVIDENCE_FIELDS, so the merged type
    // is settled before the numeric fields compare their tolerances.
    const disagreement = fieldValuesDisagree(field, winner, candidates, merged.propertyType || sorted[0]?.propertyType);
    mergedFieldEvidence[field] = {
      value: winner.value,
      confidence: scoreToConfidence(winner.score),
      sourceType: winner.sourceType,
      sourceLabel: SOURCE_TYPE_LABELS[winner.sourceType] || winner.sourceType,
      winningSource: winner.url || null,
      winningProvider: winner.provider,
      score: winner.score,
      disagreement,
      fieldVerify: winner.score < 65 || disagreement || winner.sourceType === 'generic' || winner.sourceType === 'unknown',
      evidence: candidates.map(({ score, ...item }) => ({ ...item, confidence: scoreToConfidence(score) })),
    };
  }

  // Uncapped actuals and per-building rows survive the merge regardless of
  // which record won the field votes (they usually ride the county record).
  // Each actual keeps the SOURCE TYPE of the record that supplied it — a
  // listing/AI actual must never later masquerade as a county-measured
  // value just because the merged record is county-backed (codex r6 P1).
  const mergedActuals = {};
  const actualsSourceTypes = {};
  for (const record of sorted.slice().reverse()) {
    if (!record._actuals) continue;
    const recordSourceType = record._aiSourceType
      || (record._source === 'county' ? 'county'
        : record._source === 'cadastral' ? 'cadastral'
          : classifyPropertySource(record._aiSourceUrl).type);
    for (const [key, value] of Object.entries(record._actuals)) {
      if (key === '_sourceTypes') continue;
      mergedActuals[key] = value;
      if (key !== 'pricingAdjustment') actualsSourceTypes[key] = record._actuals._sourceTypes?.[key] || recordSourceType;
    }
  }
  if (Object.keys(mergedActuals).length) {
    mergedActuals._sourceTypes = actualsSourceTypes;
    merged._actuals = mergedActuals;
  }
  const buildingsRecord = sorted.find((r) => Array.isArray(r._buildings) && r._buildings.length);
  if (buildingsRecord) merged._buildings = buildingsRecord._buildings;
  // The county's roof words ride the county record; the merge spreads only
  // the top-scoring record, so carry them from whichever record has them.
  Object.assign(merged, countyRoofWordsOf(sorted.find((r) => r.countyRoofRaw)));

  const providers = [...new Set(sorted.map((r) => r._provider).filter(Boolean))];
  const sources = sorted.flatMap((r) => r._aiSources || (r._aiSourceUrl ? [{ provider: r._provider, url: r._aiSourceUrl }] : []));
  const sourceTypes = [...new Set(sources.map((s) => s.sourceType).filter(Boolean))];
  const sourceKinds = [...new Set(sorted.map((r) => r._source).filter(Boolean))];
  const hasCountySource = sorted.some((r) => r._source === 'county');
  const hasAiSource = sorted.some((r) => r._source === 'ai');
  const hasCadastralSource = sorted.some((r) => r._source === 'cadastral');
  // Cadastral-only merges must not read as 'ai' — the FDOR roll is county
  // data, and the "sourced from AI web search" field-verify flag keys off
  // _source === 'ai'.
  merged._source = hasCountySource && !hasAiSource ? 'county'
    : hasCountySource ? 'hybrid'
    : hasCadastralSource && hasAiSource ? 'hybrid'
    : hasCadastralSource ? 'cadastral'
    : 'ai';
  merged._provider = providers.join('+') || 'ai';
  merged._aiProviders = providers;
  merged._aiSources = sources;
  merged._aiSourceUrl = sources[0]?.url || sorted.find((r) => r._aiSourceUrl)?._aiSourceUrl || null;
  merged._aiSourceTypes = sourceTypes;
  merged._aiConfidence = scoreToConfidence(Math.max(...Object.values(mergedFieldEvidence).map((item) => item.score), 0));
  merged._fieldEvidence = mergedFieldEvidence;
  merged._dataQuality = buildPropertyDataQuality(mergedFieldEvidence, providers);
  merged._raw = {
    ...(merged._raw || {}),
    _source: merged._source === 'county' ? 'county'
      : merged._source === 'cadastral' ? 'cadastral'
      : merged._source === 'hybrid' ? 'county_ai'
      : 'ai_trio',
    _provider: merged._provider,
    _providers: providers,
    _sources: sources,
    _sourceTypes: sourceTypes,
    _sourceKinds: sourceKinds,
    _fieldEvidence: mergedFieldEvidence,
    _dataQuality: merged._dataQuality,
  };
  return merged;
}

function confidenceRank(confidence) {
  if (confidence === 'high') return 3;
  if (confidence === 'medium') return 2;
  if (confidence === 'low') return 1;
  return 0;
}

function evidenceBaseScore(record) {
  return (record?._aiSourceQuality || SOURCE_TYPE_WEIGHTS.unknown) + (confidenceRank(record?._aiConfidence) * 10);
}

function fieldEvidenceFromRecord(record, field) {
  if (!record || isMissingPropertyValue(record[field])) return null;
  // unitCount is seeded to a truthy 1 on every shaped record — synthesizing
  // evidence from the seed would promote "no signal" into an authoritative
  // count after merging (countyAttestedSmallResidential could then suppress
  // the conservative commercial verdict for a multifamily record whose true
  // count is unknown — pre-push codex P1). Only an EXPLICIT evidence entry
  // makes a unit count real.
  // Shaped records carry ARRAY evidence; already-merged records carry the
  // OBJECT shape — accept either so a re-merge keeps a real count.
  // Normalize the entry shape ONCE and reuse it: reading `[0]` on the merged
  // OBJECT shape yielded undefined, so a re-merge of a county-backed record
  // fell back to _aiSourceType and a lower-authority listing count could
  // overwrite the county count (pre-push codex P1 r3).
  const entry = record._fieldEvidence?.[field];
  const existing = Array.isArray(entry) ? entry[0] : entry;
  if (field === 'unitCount' && !existing) return null;
  // The merged OBJECT shape carries the winner's sourceType but no top-level
  // sourceQuality / providerConfidence — those live on its evidence[0] (the
  // winning candidate). Falling through to the RECORD-wide _aiSourceQuality
  // let a hybrid whose unitCount came from a listing re-merge at county
  // weight 100 and beat an authoritative cadastral count (pre-push codex
  // P1 r3). Once a field has its own evidence, provenance comes from that
  // evidence only — never inherited from the record.
  const winnerEntry = Array.isArray(existing?.evidence) ? existing.evidence[0] : null;
  const sourceType = existing?.sourceType || record._aiSourceType || classifyPropertySource(record._aiSourceUrl).type;
  const sourceWeight = existing
    ? (existing.sourceQuality ?? winnerEntry?.sourceQuality ?? SOURCE_TYPE_WEIGHTS[sourceType] ?? SOURCE_TYPE_WEIGHTS.unknown)
    : (record._aiSourceQuality || SOURCE_TYPE_WEIGHTS[sourceType] || SOURCE_TYPE_WEIGHTS.unknown);
  const confidence = existing
    ? (existing.providerConfidence ?? winnerEntry?.providerConfidence ?? null)
    : record._aiConfidence;
  const score = Math.min(100, sourceWeight + confidenceRank(confidence) * 10);
  return {
    field,
    value: record[field],
    provider: existing?.provider || existing?.winningProvider || record._provider || 'ai',
    url: existing?.url || existing?.winningSource || record._aiSourceUrl || null,
    sourceType,
    sourceQuality: sourceWeight,
    providerConfidence: confidence || null,
    score,
  };
}

function buildRecordEvidence(parsed, provider, sourceMeta) {
  const evidence = {};
  for (const field of PROPERTY_EVIDENCE_FIELDS) {
    if (isMissingPropertyValue(parsed[field])) continue;
    evidence[field] = [{
      field,
      value: parsed[field],
      provider,
      url: parsed.source || null,
      sourceType: sourceMeta.type,
      sourceQuality: sourceMeta.weight,
      providerConfidence: parsed.confidence || null,
    }];
  }
  return evidence;
}

function refreshRecordSourceEvidence(record) {
  if (!record?._aiSourceUrl) return record;
  const meta = propertySourceEvidence(record._aiSourceUrl, record._provider);
  if (meta.weight > (record._aiSourceQuality || 0)) {
    record._aiSourceType = meta.type;
    record._aiSourceQuality = meta.weight;
    record._raw = {
      ...(record._raw || {}),
      _sourceUrl: record._aiSourceUrl,
      _sourceType: meta.type,
      _sourceQuality: meta.weight,
    };
  }
  for (const evidenceItems of Object.values(record._fieldEvidence || {})) {
    for (const item of evidenceItems || []) {
      if (!item.url) item.url = record._aiSourceUrl;
      if (!item.sourceType || item.sourceType === 'unknown') {
        item.sourceType = meta.type;
        item.sourceQuality = meta.weight;
      }
    }
  }
  return record;
}

// Exact domain-or-subdomain match — never substring. A substring check reads
// "marondahomes.com" as homes.com (builder classified as listing) and any
// "…zillow…" vanity host as Zillow.
function hostMatchesDomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function hostMatchesAny(host, domains) {
  return domains.some((domain) => hostMatchesDomain(host, domain));
}

// County authority comes from the address/parcel adapters that actually
// retrieved the record. A model's URL claim alone cannot verify its facts.
function propertySourceEvidence(url, provider) {
  const source = classifyPropertySource(url);
  if (AI_PROPERTY_PROVIDERS.has(provider) && ['county', 'cadastral'].includes(source.type)) {
    return { type: 'model_inference', weight: SOURCE_TYPE_WEIGHTS.model_inference };
  }
  return source;
}

function hasUnconfirmedCountyEvidence(record) {
  return Object.values(record?._fieldEvidence || {}).some((entry) => {
    const candidates = Array.isArray(entry) ? entry : entry?.evidence || [entry];
    return candidates.some((item) => AI_PROPERTY_PROVIDERS.has(item?.provider || item?.winningProvider)
      && ['county', 'cadastral'].includes(item?.sourceType));
  });
}

function classifyPropertySource(url) {
  if (!url || typeof url !== 'string') return { type: 'unknown', weight: SOURCE_TYPE_WEIGHTS.unknown };
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { type: 'unknown', weight: SOURCE_TYPE_WEIGHTS.unknown };
  }
  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
  const path = parsed.pathname.toLowerCase();

  // County appraiser sites AND each county's own parcel GIS map service
  // (county-parcel-gis.js) — all county-grade authoritative rolls.
  if (hostMatchesAny(host, ['manateepao.gov', 'sc-pa.com', 'sarasotapropertyappraiser.gov', 'ccappraiser.com', 'scgov.net', 'charlottecountyfl.gov', 'hcpafl.org'])) {
    if (/^\/(?:search\/?|propertysearch\/?)?$/.test(path) && !/^#\/parcel\/basic\/[^/]+/i.test(parsed.hash)) {
      return { type: 'generic', weight: SOURCE_TYPE_WEIGHTS.generic };
    }
    return { type: 'county', weight: SOURCE_TYPE_WEIGHTS.county };
  }
  if (hostMatchesDomain(host, 'arcgis.com') && path.includes('florida_statewide_cadastral')) {
    return { type: 'cadastral', weight: SOURCE_TYPE_WEIGHTS.cadastral };
  }
  if (hostMatchesDomain(host, 'buildzoom.com') || path.includes('permit')) {
    return { type: 'permit', weight: SOURCE_TYPE_WEIGHTS.permit };
  }
  if (hostMatchesAny(host, [
    'drhorton.com', 'pulte.com', 'lennar.com', 'mihomes.com', 'taylormorrison.com',
    'mattamyhomes.com', 'neal-communities.com', 'kbhome.com', 'davidweekleyhomes.com',
    'meritagehomes.com', 'ryanhomes.com', 'richmondamerican.com', 'richmond-american.com',
    'homesbywestbay.com', 'marondahomes.com',
  ])) {
    return { type: 'builder', weight: SOURCE_TYPE_WEIGHTS.builder };
  }
  // Commercial listing sites (LoopNet/Crexi/CommercialCafe) ride the same
  // lane as residential listings — the prompt sends the model there for
  // warehouse/office leads, and an unknown-classified source would score the
  // record below the field-verify bar and strip its commercial signal out of
  // detectCategory (codex P2 #2718).
  if (hostMatchesAny(host, [
    'zillow.com', 'redfin.com', 'homes.com', 'realtor.com', 'trulia.com', 'compass.com',
    'loopnet.com', 'crexi.com', 'commercialcafe.com',
  ])) {
    if (isGenericListingPath(path)) return { type: 'generic', weight: SOURCE_TYPE_WEIGHTS.generic };
    return { type: 'listing', weight: SOURCE_TYPE_WEIGHTS.listing };
  }
  if (hostMatchesAny(host, ['apartments.com', 'era.com', 'liveinswflorida.com', 'villageshomefinder.com', 'bradentonhomelocator.com'])) {
    if (isGenericListingPath(path)) return { type: 'generic', weight: SOURCE_TYPE_WEIGHTS.generic };
    return { type: 'aggregator', weight: SOURCE_TYPE_WEIGHTS.aggregator };
  }
  return { type: isGenericListingPath(path) ? 'generic' : 'unknown', weight: isGenericListingPath(path) ? SOURCE_TYPE_WEIGHTS.generic : SOURCE_TYPE_WEIGHTS.unknown };
}

function isGenericListingPath(path) {
  const normalized = String(path || '').toLowerCase();
  return normalized === '/'
    || normalized.includes('/short-term/')
    || normalized.includes('/apartments/')
    || normalized.includes('/real-estate/')
    || normalized.includes('/homes-for-sale/')
    || normalized.includes('/new-homes/')
    || /^\/[a-z-]+-fl\/?$/.test(normalized)
    || /^\/[a-z-]+-fl\/(rentals|short-term|apartments)\/?$/.test(normalized);
}

function normalizeEvidenceValue(value) {
  if (typeof value === 'string') return value.trim().toUpperCase();
  if (typeof value === 'number') return String(Math.round(value * 10) / 10);
  return JSON.stringify(value);
}

// Numeric fields compare with the documented equivalence tolerances (2,154
// vs 2,155 sqft is rounding, not a dispute); everything else stays exact.
// Stories are exact by rule. The tolerance class comes from the property's
// TYPE — a 5,000 sqft retail suite uses the commercial max(100, 2%), not
// the stricter residential band its size alone would suggest; the value
// threshold is only the fallback when no type resolved.
function fieldValuesDisagree(field, winner, candidates, propertyType) {
  const numericKindFor = {
    squareFootage: (value) => (
      isCommercialBuildingType(propertyType) || Number(value) > RESIDENTIAL_BUILDING_SQFT_MAX
        ? 'building_area_sqft' : 'residential_living_area_sqft'),
    lotSize: () => 'parcel_area_sqft',
  }[field];
  if (numericKindFor && Number.isFinite(Number(winner.value))) {
    const { valuesEquivalent } = require('./property-facts-v2');
    const kind = numericKindFor(winner.value);
    return candidates.some((item) => Number.isFinite(Number(item.value))
      && !valuesEquivalent(kind, Number(item.value), Number(winner.value)));
  }
  const uniqueValues = [...new Set(candidates.map((item) => normalizeEvidenceValue(item.value)))];
  return uniqueValues.length > 1;
}

function scoreToConfidence(score) {
  if (score >= 95) return 'high';
  if (score >= 65) return 'medium';
  if (score > 0) return 'low';
  return 'unknown';
}

function buildPropertyDataQuality(fieldEvidence, providers) {
  const values = Object.values(fieldEvidence || {});
  const criticalFields = ['squareFootage', 'lotSize', 'stories', 'propertyType'];
  const verifiedCriticalFields = criticalFields.filter((field) => fieldEvidence?.[field] && !fieldEvidence[field].fieldVerify);
  const criticalCovered = verifiedCriticalFields.length;
  const avgEvidenceScore = values.length
    ? Math.round(values.reduce((sum, item) => sum + (item.score || 0), 0) / values.length)
    : 0;
  const criticalCoverageScore = Math.round((criticalCovered / criticalFields.length) * 100);
  const avgScore = values.length ? Math.min(avgEvidenceScore, criticalCoverageScore) : 0;
  const verifyCount = values.filter((item) => item.fieldVerify).length;
  const sourceTypes = [...new Set(values.map((item) => item.sourceType).filter(Boolean))];
  const level = avgScore >= 85 && criticalCovered === criticalFields.length && verifyCount === 0
    ? 'high'
    : avgEvidenceScore >= 60 && criticalCovered >= 2
      ? 'medium'
      : 'low';
  return {
    level,
    score: avgScore,
    evidenceScore: avgEvidenceScore,
    criticalCoverageScore,
    providerCount: providers?.length || 0,
    providers: providers || [],
    sourceTypes,
    verifiedCriticalFields: criticalCovered,
    totalCriticalFields: criticalFields.length,
    missingCriticalFields: criticalFields.filter((field) => !fieldEvidence?.[field]),
    verifyCriticalFields: criticalFields.filter((field) => fieldEvidence?.[field]?.fieldVerify),
    fieldVerifyCount: verifyCount,
  };
}

function isMissingPropertyValue(value) {
  return value == null || value === '' || value === 0 || value === 'UNKNOWN';
}

function extractOpenAIText(data) {
  if (typeof data?.output_text === 'string') return data.output_text;
  const parts = [];
  for (const item of data?.output || []) {
    for (const content of item?.content || []) {
      if (content?.type === 'output_text' && content.text) parts.push(content.text);
      if (content?.type === 'text' && content.text) parts.push(content.text);
    }
  }
  return parts.join('');
}

function extractOpenAISources(data) {
  const sources = [];
  for (const item of data?.output || []) {
    const actionSources = item?.action?.sources || [];
    for (const source of actionSources) {
      if (source?.url) sources.push({ provider: 'openai', url: source.url, title: source.title || null });
    }
    for (const content of item?.content || []) {
      for (const ann of content?.annotations || []) {
        if (ann?.type === 'url_citation' && ann.url) {
          sources.push({ provider: 'openai', url: ann.url, title: ann.title || null });
        }
      }
    }
  }
  return sources;
}

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.filter((part) => !part.thought && part.text).map((part) => part.text).join('')
    || parts.filter((part) => part.text).map((part) => part.text).join('');
}

function summarizeProviderError(err) {
  const message = err?.message || String(err || '');
  const status = message.match(/\b(?:HTTP|OpenAI|Gemini|Claude)?\s*(\d{3})\b/)?.[1] || null;
  return {
    name: err?.name || 'Error',
    code: err?.code || null,
    status,
    aborted: err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
  };
}

// The county-roll MATCHER's version (address-match round 1, PR 3). A cached
// roll-miss row (no county evidence) records the matcher that failed to
// place it; when the matcher changes — a new route alias, a suffix spelling,
// a guard, a new county source — the row is a stale failure and the next
// lookup re-runs instead of waiting out the 21-day roll-miss TTL. Bump this
// string in the PR that changes the matcher; a cached hit with county
// evidence is never affected, and tech-verified overrides live on the same
// row and survive (they are re-applied to the live result).
//   2026-10-03  route aliases (#5641), USPS suffix table / Charlotte situs
//               ZIP / Florida-only geocode (#5661), multi-situs cell split
const ROLL_MATCHER_VERSION = '2026-10-03';

module.exports = {
  ROLL_MATCHER_VERSION,
  // Lot values from the county parsers are capped at this bound —
  // consumers combining them with UNCAPPED figures (e.g. _buildings gross
  // areas) must treat an at-cap lot as unusable for geometry math.
  COUNTY_LOT_SQFT_MAX: LOT_SQFT_MAX,
  auditAddressHouseNumber,
  // Exported for the read-only replay harness (scripts/property-lookup-replay.js).
  normalizeCountyStreetLine,
  hasCountyEvidence,
  hasCountyPricingCore,
  hasUnconfirmedCountyEvidence,
  buildPropertyDataQuality,
  detectUnassessedVacantParcel,
  countyRollVacant,
  detectVacantRollBareLandImagery,
  detectStaleImageryTurfConflict,
  detectMultiSitusMasterParcel,
  isPreMarkerParkRecord,
  canonicalLookupAddress,
  lookupStoriesFromAI,
  lookupStoriesEvidenceFromAI,
  lookupPropertyFromAI,
  lookupPropertyFromOpenAI,
  lookupPropertyFromGemini,
  lookupPropertyFromManateePAO,
  lookupPropertyFromSarasotaPAO,
  lookupPropertyFromCharlottePAO,
  lookupPropertyFromHillsboroughPAO,
  lookupPropertyFromCountyRecords,
  lookupPropertyFromAITrio,
  condoUnitFolioEnabled,
  addressMayNameUnit,
  lookupPropertyFromCountyByParcel,
  searchCountyParcelByAddress,
  _private: {
    normalizeCountyConstruction,
    findCharlottePrimaryRoofing,
    applyCountyGisTypeOverride,
    attachParcelMeta,
    buildCadastralRecord,
    preserveCountyGisLandUse,
    preserveCountyGisImpervious,
    preserveMultiSitusParcelSignal,
    stampMultiSitusParcelSignal,
    isMobileHomeParkParcel,
    mobileHomeParkSignalFromParcel,
    splitPaoSitusCell,
    buildPropertyDataQuality,
    canonicalLookupAddress,
    canUseParcelGis,
    dorUcPropertyType,
    fetchManateeParcelDetails,
    fetchSarasotaParcelDetails,
    searchSarasotaParcel,
    COUNTY_PROVIDERS,
    fetchCharlotteParcelDetails,
    fetchHillsboroughParcelDetails,
    geoOpensCountyGate,
    hasCountyPricingCore,
    hasAnyPropertyFact,
    coerceStrictInt,
    parseStoriesJSON,
    coerceBuildingSqftDetailed,
    coerceStoriesValue,
    leadingHouseNumber,
    parcelGisPrecision,
    situsHouseNumberMismatch,
    aggregateSitusVerdict,
    applyGisParcelGuards,
    groupParentParcelBuildings,
    livePointQueryBudgetMs,
    addressHasSubpremise,
    FL_FLOOR_RE,
    normalizeCountyStreetLine,
    stripUnitDesignators,
    resolveAggregateUnitParcel,
    aggregateUnitDesignatorMatch,
    typedDwellingUnit,
    withholdAssociationLand,
    situsHouseNumberExactMatch,
    houseNumberFromSourceUrl,
    slugAddressLine,
    aiRecordHouseNumberMismatch,
    lookupPropertyFromManateePAO,
    lookupPropertyFromSarasotaPAO,
    lookupPropertyFromCharlottePAO,
    lookupPropertyFromHillsboroughPAO,
    lookupPropertyFromCountyRecords,
    manateeAddressSearchCandidates,
    countyAddressSearchCandidates,
    mergePropertyRecords,
    normalizeLookupPropertyType,
    manateePoolFeatures,
    parseManateePaoRecord,
    parseSarasotaPaoRecord,
    parseCharlottePaoRecord,
    parseHillsboroughPaoRecord,
    parsePropertyJSON,
    garageDockFactsFromFeatures,
    imperviousFactsFromFeatures,
    poolFactsFromFeatures,
    sarasotaPoolFeatures,
    charlottePoolFeatures,
    hillsboroughPoolFeatures,
    hillsboroughLotSqft,
    pickManateeSearchResult,
    pickSarasotaPrimaryBuildingLink,
    pickSarasotaSearchResult,
    pickCharlotteAddressResult,
    pickHillsboroughAddressResult,
    pickPrimaryHtmlBuilding,
    classifyPropertySource,
    coerceBuildingSqft,
    isCommercialBuildingType,
    parcelLooksCommercial,
    extractAuditZip,
    shapeAsPropertyRecord,
    normalizeCountyRoof,
    roofStyleHintFromWords,
    countyRoofDetail,
    shouldQueryManateePAO,
    shouldQuerySarasotaPAO,
    shouldQueryCharlottePAO,
    shouldQueryHillsboroughPAO,
  },
};
