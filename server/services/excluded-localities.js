/**
 * Localities Waves does NOT serve, even where the county is otherwise served.
 * The ONE text-evidence list every service-area decision reads (inspection
 * route, call pipeline legacy veto, address validation, triage flags), so a
 * caller naming an excluded place without a county still fails closed.
 *
 * No dependencies on purpose: services/service-area.js and
 * services/call-triage-flags.js both read it, and they require each other.
 *
 *  - DeSoto County (Arcadia): owner ruling 2026-09-30. Whole county.
 *  - Punta Gorda, FL: owner ruling 2026-10-22 ("block punta gorda"). City
 *    only at the time. There is deliberately NO lat/lng box for it: the city
 *    sits beside Port Charlotte, so only city / ZIP text evidence decides.
 *  - NOT YET SERVED: places held for new customers until a capacity/territory
 *    change. Owner ruling 2026-12-17 ("the furthest we go north right now is
 *    Palmetto/Parrish, and Duette"): all 6 South Hillsborough towns (Ruskin,
 *    Apollo Beach, Sun City Center, Wimauma, Gibsonton, Riverview) and their
 *    8 ZIPs (33534, 33569, 33570, 33572, 33573, 33578, 33579, 33598), plus
 *    "hillsborough county" (never bare "hillsborough"), are excluded here so
 *    every reader below (inspection route, address validation, call veto,
 *    triage flag, public property lookup verdict, lead webhook) refuses them.
 *    New leads and new bookings only: existing served customers keep their
 *    visits, reschedules and re-service. Manatee streets named "Riverview Blvd"
 *    or "Riverview Dr" never match because normalizeLocality/townNamed match
 *    exact locality names, not substrings.
 *
 * Keys are normalized by normalizeLocality (lower-case, punctuation to
 * spaces, "ft"/"ft." -> "fort", single spaces).
 */

const { zipToCity } = require('../utils/zip-to-city');

const DESOTO_LOCALITIES = Object.freeze(new Set([
  'arcadia', 'southeast arcadia', 'se arcadia', 'nocatee', 'fort ogden',
  'lake suzy', 'brownville', 'pine level', 'hull', 'fort winder', 'owens',
  'joshua', 'liverpool', 'sunnybreeze', 'desoto', 'de soto', 'desoto county',
  'de soto county',
]));
const DESOTO_ZIPS = Object.freeze(new Set(['34265', '34266', '34267', '34268', '34269']));

const PUNTA_GORDA_LOCALITIES = Object.freeze(new Set(['punta gorda', 'punta gorda isles']));
// ZIPs that are Punta Gorda only. 33980 (Charlotte Harbor) and 33983 (Deep
// Creek) are shared with Port Charlotte-area addresses, and 33982 with Babcock
// Ranch (served), so they are NOT here:
// the city name decides for those, and the ZIP alone keeps current behavior.
const PUNTA_GORDA_ZIPS = Object.freeze(new Set(['33950', '33951', '33955']));
// ZIPs shared between Punta Gorda and a served town: only the city decides.
const PUNTA_GORDA_SHARED_ZIPS = Object.freeze(new Set(['33980', '33982', '33983']));

// Places held for new customers until territory expands north of Manatee County.
// Owner ruling 2026-12-17: furthest north right now is Palmetto, Parrish, and Duette.
// All 6 South Hillsborough towns + "hillsborough county" (never bare "hillsborough")
// and their 7 Hillsborough-only ZIPs are excluded here. 33598 is shared between
// Wimauma (Hillsborough, excluded) and Duette (Manatee, served), so it lives in
// NOT_YET_SERVED_SHARED_ZIPS / SHARED_ZIP_TOWNS below so the city/county decides.
const NOT_YET_SERVED_LOCALITIES = Object.freeze(new Set([
  'ruskin', 'apollo beach', 'sun city center', 'wimauma', 'gibsonton', 'riverview',
  'hillsborough county',
]));
const NOT_YET_SERVED_ZIPS = Object.freeze(new Set([
  '33534', '33569', '33570', '33572', '33573', '33578', '33579',
]));
const NOT_YET_SERVED_SHARED_ZIPS = Object.freeze(new Set(['33598']));

function normalizeLocality(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[.,]/g, ' ')
    .replace(/\bft\b/g, 'fort')
    .replace(/\s+/g, ' ')
    .trim();
}

const zip5 = (zip) => String(zip || '').trim().slice(0, 5);

function isDesotoLocality(city) {
  return DESOTO_LOCALITIES.has(normalizeLocality(city)) || DESOTO_LOCALITIES.has(townNamed(city));
}
function isDesotoZip(zip) {
  return DESOTO_ZIPS.has(zip5(zip));
}
function isPuntaGordaLocality(city) {
  return PUNTA_GORDA_LOCALITIES.has(normalizeLocality(city)) || PUNTA_GORDA_LOCALITIES.has(townNamed(city));
}
function isPuntaGordaZip(zip) {
  return PUNTA_GORDA_ZIPS.has(zip5(zip));
}
function isPuntaGordaSharedZip(zip) {
  return PUNTA_GORDA_SHARED_ZIPS.has(zip5(zip));
}
function isNotYetServedSharedZip(zip) {
  return NOT_YET_SERVED_SHARED_ZIPS.has(zip5(zip));
}
function isSharedExcludedZip(zip) {
  return isPuntaGordaSharedZip(zip) || isNotYetServedSharedZip(zip);
}
// The town an address parse's "city" really names, with a state, a ZIP or ZIP+4 tail and a leading unit ("Apt 4") removed:
// "Punta Gorda Fl 33982" -> "punta gorda", "Fl 33982-1234" -> "".
function townNamed(city) {
  return normalizeLocality(city)
    .replace(/\b\d{5}(?:[-\s]\d{4})?\b/g, ' ')
    .replace(/\b(?:fl|florida)\b/g, ' ')
    .replace(/^(?:(?:apt|apartment|unit|ste|suite|bldg|building|lot|spc|rm|room)\b\s*\S*|#\s*\S*)\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}
// Words an address parse can leave where a city should be: a street direction, a unit word, a state. None is a town.
const NON_TOWN_WORDS = Object.freeze(new Set([
  'n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw', 'north', 'south', 'east', 'west', 'northeast', 'northwest', 'southeast', 'southwest',
  'apt', 'apartment', 'unit', 'ste', 'suite', 'bldg', 'building', 'lot', 'spc', 'rm', 'room', 'fl', 'florida',
]));
// True when a city / address part names a town: something is left after the tails and unit are removed, it has no digit, and it is
// not a direction or unit word.
function namesTown(city) {
  const named = townNamed(city);
  return !!named && !/\d/.test(named) && !NON_TOWN_WORDS.has(named);
}
// A ZIP Punta Gorda shares with a served town cannot say which town an address is in: with no city beside it the area is
// UNKNOWN, never served. EVERY service-area reader answers an unknown / recoverable verdict for it through this one
// predicate (address validation, inspection booking, call veto and triage flag, public property lookup, prospect list).
// A city counts as evidence only when it names a town (namesTown): a state / ZIP tail ("FL 33982") or a street direction ("NE")
// that an address parse took for a city is not one. `trustInferred: false` (a stored address, or a reader with no lookup to
// place the pin) also refuses a city that is just what the ZIP maps to: the lead webhook fills a cityless submission from the
// ZIP, so that city proves nothing about which town the address is in.
// On a shared ZIP only a town KNOWN on that ZIP counts (a per-ZIP allow-list, not a deny-list): "USA", "Unknown", "N/A",
// any other odd parse, or a real town on the wrong ZIP never clears the guard. An unusual real name goes to review, which
// fails closed. Punta Gorda is listed so the reader's own exclusion check refuses it, not this guard.
const PG_NAMES = ['punta gorda', 'punta gorda isles'];
const SHARED_ZIP_TOWNS = Object.freeze({
  33980: Object.freeze(new Set(['port charlotte', 'charlotte harbor', ...PG_NAMES])),
  33982: Object.freeze(new Set(['babcock ranch', 'port charlotte', 'cleveland', ...PG_NAMES])),
  33983: Object.freeze(new Set(['port charlotte', 'deep creek', 'harbour heights', ...PG_NAMES])),
  // 33598 spans Wimauma (Hillsborough, excluded) and northern Duette (Manatee, served).
  33598: Object.freeze(new Set(['duette', 'wimauma'])),
});
// True when a city / address part names a town known on this shared ZIP.
function namesSharedZipTown(city, zip) {
  const towns = SHARED_ZIP_TOWNS[zip5(zip)];
  return !!towns && namesTown(city) && towns.has(townNamed(city));
}
function sharedZipNeedsCity(city, zip, { trustInferred = true } = {}) {
  if (!isSharedExcludedZip(zip)) return false;
  return !namesSharedZipTown(city, zip) || (!trustInferred && townNamed(city) === normalizeLocality(zipToCity(zip)));
}
function isNotYetServedLocality(city) {
  return NOT_YET_SERVED_LOCALITIES.has(normalizeLocality(city)) || NOT_YET_SERVED_LOCALITIES.has(townNamed(city));
}
function isNotYetServedZip(zip) {
  return NOT_YET_SERVED_ZIPS.has(zip5(zip));
}

// Any excluded place (DeSoto, Punta Gorda, any not-yet-served place), by city name or by a ZIP that belongs only to one.
function isExcludedLocality(city) {
  return isDesotoLocality(city) || isPuntaGordaLocality(city) || isNotYetServedLocality(city);
}
function isExcludedZip(zip) {
  return isDesotoZip(zip) || isPuntaGordaZip(zip) || isNotYetServedZip(zip);
}

module.exports = {
  DESOTO_LOCALITIES, DESOTO_ZIPS, PUNTA_GORDA_LOCALITIES, PUNTA_GORDA_ZIPS, PUNTA_GORDA_SHARED_ZIPS,
  NOT_YET_SERVED_LOCALITIES, NOT_YET_SERVED_ZIPS, NOT_YET_SERVED_SHARED_ZIPS, SHARED_ZIP_TOWNS,
  normalizeLocality,
  isDesotoLocality, isDesotoZip, isPuntaGordaLocality, isPuntaGordaZip, isPuntaGordaSharedZip,
  isNotYetServedSharedZip, isSharedExcludedZip, sharedZipNeedsCity, namesSharedZipTown, townNamed, namesTown,
  isNotYetServedLocality, isNotYetServedZip,
  isExcludedLocality, isExcludedZip,
};
