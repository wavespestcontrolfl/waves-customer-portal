/**
 * Server-side out-of-service-area guard for public lead intake (POST /api/leads
 * and POST /api/webhooks/lead, including tokenless hold). Owner ruling 2026-12-17:
 * furthest north is Palmetto, Parrish, and Duette. Uniform HTTP 400 with zero DB
 * history lookup (no existence oracle), canonical allowlisted log/payload values
 * only (zero raw PII), and fail-open on non-FL states, blanks, typos, or conflicts.
 */
const { CITY_TO_LOCATION } = require('../config/locations');
const { zipToCity } = require('../utils/zip-to-city');
const { parseRawAddress } = require('../utils/address-normalizer');
const { isInServiceAreaCounty } = require('./call-triage-flags');
const {
  isExcludedLocality, isExcludedZip, isPuntaGordaLocality, isPuntaGordaZip,
  isNotYetServedSharedZip, isSharedExcludedZip, normalizeLocality, townNamed,
} = require('./excluded-localities');
const { namesExcludedPlace, zipFromAddressText } = require('./service-area');

const OUT_OF_AREA_ERROR_MESSAGE =
  "We don't serve that address yet — our service area runs from Palmetto, Parrish, and Duette south through Sarasota and Port Charlotte.";
const EXCLUDED_COUNTY_RE = /\b(?:hillsborough|desoto|de\s+soto)\b/i;
const CHARLOTTE_COUNTY_RE = /^charlotte(?:\s+county)?$/i;
const FLORIDA_STATE_RE = /^(?:fl|florida)$/i;

const CANONICAL_EXCLUDED_LABELS = Object.freeze({
  'apollo beach': 'Apollo Beach', arcadia: 'Arcadia', brownville: 'Brownville',
  'de soto': 'DeSoto County', 'de soto county': 'DeSoto County', desoto: 'DeSoto County',
  'desoto county': 'DeSoto County', 'fort ogden': 'Fort Ogden', 'fort winder': 'Fort Winder',
  gibsonton: 'Gibsonton', 'hillsborough county': 'Hillsborough County', hull: 'Hull',
  joshua: 'Joshua', 'lake suzy': 'Lake Suzy', liverpool: 'Liverpool', nocatee: 'Nocatee',
  owens: 'Owens', 'pine level': 'Pine Level', 'punta gorda': 'Punta Gorda',
  'punta gorda isles': 'Punta Gorda', riverview: 'Riverview', ruskin: 'Ruskin',
  'se arcadia': 'Arcadia', 'southeast arcadia': 'Arcadia',
  'sun city center': 'Sun City Center', sunnybreeze: 'Sunnybreeze', wimauma: 'Wimauma',
});

function isKnownServedCity(city) {
  const key = normalizeLocality(city);
  return Boolean(key && CITY_TO_LOCATION[key] && !isExcludedLocality(key));
}

function firstNonEmpty(values) {
  for (const value of values) {
    const text = String(value || '').trim();
    if (text) return text;
  }
  return '';
}

function isExplicitNonFloridaState(state) {
  const cleaned = String(state || '').trim();
  return Boolean(cleaned && !FLORIDA_STATE_RE.test(cleaned));
}

function commaPartsMatching(rawText, predicate) {
  if (!rawText) return '';
  for (const part of String(rawText).split(',')) {
    const trimmed = part.trim();
    if (trimmed && predicate(trimmed)) return trimmed;
  }
  return '';
}

function canonicalExcludedCity(city, zip, county) {
  for (const candidate of [normalizeLocality(city), townNamed(city)]) {
    if (candidate && CANONICAL_EXCLUDED_LABELS[candidate]) return CANONICAL_EXCLUDED_LABELS[candidate];
  }
  if (zip && (isExcludedZip(zip) || isSharedExcludedZip(zip))) {
    const mapped = zipToCity(zip);
    if (mapped) return mapped;
  }
  const countyKey = normalizeLocality(county);
  if (countyKey && CANONICAL_EXCLUDED_LABELS[countyKey]) return CANONICAL_EXCLUDED_LABELS[countyKey];
  if (/hillsborough/i.test(county || '')) return 'Hillsborough County';
  if (/de\s*soto/i.test(county || '')) return 'DeSoto County';
  return '';
}

function canonicalExcludedZip(zip) {
  return /^\d{5}$/.test(zip || '') && (isExcludedZip(zip) || isSharedExcludedZip(zip)) ? zip : '';
}

function extractLeadGeoSignals(input) {
  const opts = input || {};
  const norm = opts.normalizedAddress || {};
  const intake = opts.intake || {};
  const body = opts.body || {};
  const rawText = firstNonEmpty([opts.rawAddress, intake.rawAddress, body.address, intake.address, intake.fullAddress]);
  const parsedRaw = rawText ? parseRawAddress(rawText) : null;
  const normZip = String(norm.zip || '').trim().slice(0, 5);
  const rawZip = zipFromAddressText(rawText) || '';
  const normCity = String(norm.city || '').trim();
  const rawCity = String(parsedRaw && parsedRaw.city || '').trim();
  const rawExcludedTown = commaPartsMatching(rawText, isExcludedLocality);
  const rawServedTown = commaPartsMatching(rawText, isKnownServedCity);
  return {
    city: firstNonEmpty([normCity, rawCity, rawExcludedTown]),
    normCity, rawCity, rawExcludedTown, rawServedTown,
    states: [norm.state, body.state, parsedRaw && parsedRaw.state],
    zip: normZip || rawZip, normZip, rawZip, rawText,
    county: firstNonEmpty([body.county, body.address_county, body.addressCounty]),
  };
}

function isServedZip(zip) {
  return Boolean(zip && zipToCity(zip) && !isExcludedZip(zip) && !isSharedExcludedZip(zip));
}

function hasAnyServedSignal(s) {
  return isServedZip(s.normZip) || isServedZip(s.rawZip)
    || isKnownServedCity(s.normCity) || isKnownServedCity(s.rawCity) || Boolean(s.rawServedTown);
}

function matchExclusionReason(s) {
  if (s.zip && isExcludedZip(s.zip)) return 'excluded_zip';
  if ((s.city && isExcludedLocality(s.city)) || s.rawExcludedTown) return 'excluded_locality';
  if (s.county && EXCLUDED_COUNTY_RE.test(s.county)) return 'excluded_county';
  if (!s.city && !s.zip && s.rawText && namesExcludedPlace({ text: s.rawText })) return 'excluded_text';
  return null;
}

function detectDefinitiveOutOfAreaLead(input) {
  const s = extractLeadGeoSignals(input);
  if (s.states.some(isExplicitNonFloridaState)) return null;
  if (hasAnyServedSignal(s)) return null;

  if (s.county && isInServiceAreaCounty(s.county)) {
    const isCharlotte = CHARLOTTE_COUNTY_RE.test(s.county);
    if (isCharlotte && (isPuntaGordaLocality(s.city) || isPuntaGordaZip(s.zip))) {
      return { city: 'Punta Gorda', zip: canonicalExcludedZip(s.zip), reason: 'excluded_punta_gorda' };
    }
    return null;
  }

  const reason = matchExclusionReason(s);
  if (!reason) return null;
  return {
    city: canonicalExcludedCity(s.city || s.rawExcludedTown, s.zip, s.county),
    zip: canonicalExcludedZip(s.zip),
    reason,
  };
}

function outOfAreaLeadRejectionPayload(outOfArea) {
  const info = outOfArea || {};
  return {
    error: OUT_OF_AREA_ERROR_MESSAGE,
    code: 'out_of_area',
    outOfArea: { city: info.city || '', zip: info.zip || '' },
  };
}

/** Avoids inferring excluded 'Wimauma' onto cityless shared-ZIP 33598 leads (could be Duette). */
function inferredLeadZipCity(zip) {
  return isNotYetServedSharedZip(zip) ? '' : (zipToCity(zip) || '');
}

function rejectOutOfAreaLeadIfApplicable(input) {
  const opts = input || {};
  const outOfArea = detectDefinitiveOutOfAreaLead(opts);
  if (!outOfArea) return false;
  if (opts.logger && typeof opts.logger.info === 'function') {
    opts.logger.info('[lead-webhook] Rejected out-of-area lead', {
      city: outOfArea.city || null,
      zip: outOfArea.zip || null,
      source: opts.source || 'unknown',
      reason: outOfArea.reason,
    });
  }
  opts.res.status(400).json(outOfAreaLeadRejectionPayload(outOfArea));
  return true;
}

module.exports = {
  OUT_OF_AREA_ERROR_MESSAGE,
  CANONICAL_EXCLUDED_LABELS,
  detectDefinitiveOutOfAreaLead,
  inferredLeadZipCity,
  outOfAreaLeadRejectionPayload,
  rejectOutOfAreaLeadIfApplicable,
};
