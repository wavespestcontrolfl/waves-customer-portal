/**
 * Estimator Engine — address comparison helpers, shared by the orchestrator
 * (re-gather decisions) and the draft builder (multi-property duplicate
 * guard). False negatives are cheap (an extra re-lookup / an extra draft the
 * operator dedupes); a false positive prices or suppresses the wrong parcel.
 */

const {
  parseRawAddress,
  splitStreetLineUnit,
  unitLineValueKey,
} = require('../../utils/address-normalizer');

const STREET_TOKEN_ALIASES = {
  street: 'st', avenue: 'ave', road: 'rd', drive: 'dr', lane: 'ln', court: 'ct',
  boulevard: 'blvd', place: 'pl', circle: 'cir', terrace: 'ter', parkway: 'pkwy',
  highway: 'hwy', north: 'n', south: 's', east: 'e', west: 'w',
  northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw',
};

// The composer ADDING locality to a bare street is re-gather-worthy even
// when the street segment matches — the bare-street lookup can have resolved
// the wrong parcel on SWFL's repeated street names.
function addressAddsLocality(candidate, baseline) {
  const hasLocality = (s) => {
    const tail = String(s || '').split(',').slice(1).join(' ');
    return /\d{5}/.test(tail) || /[a-z]/i.test(tail.replace(/\bfl(orida)?\b/gi, ''));
  };
  return hasLocality(candidate) && !hasLocality(baseline);
}

// Full first-segment comparison (house number + entire street line) with
// suffix/directional normalization, then city/ZIP agreement: "123 Palm St" ≠
// "123 Palm Ave", and the same street in a different city/ZIP is a different
// parcel (SWFL street names repeat across cities).
// Numbered-route designators, canonicalized BEFORE the single-token alias
// map: 'State Road 64', 'State Rd 64', and 'SR 64' are the same route, as
// are 'US Highway 41' / 'US Hwy 41' / 'US 41' and 'Route 41' / 'Rte 41' /
// 'Rt 41'. Pair rewrites fire only on the exact designator pairs, so a
// street NAMED 'State St' or a token like 'us' inside a name is untouched —
// non-route addresses normalize byte-identically to before. NOTE: this
// module is shared beyond the estimator (estimate-membership-context,
// intelligence-bar estimate-tools) — changes here must run those suites.
const ROUTE_PAIR_REWRITES = [
  [['state', 'road'], 'sr'], [['state', 'rd'], 'sr'], [['state', 'route'], 'sr'],
  [['county', 'road'], 'cr'], [['county', 'rd'], 'cr'],
  [['us', 'highway'], 'us'], [['us', 'hwy'], 'us'],
];
const ROUTE_SINGLE_REWRITES = { route: 'rt', rte: 'rt' };
// A parsed "city" consisting of ONLY a directional token is a mis-split
// post-directional street suffix, never a locality.
const BARE_DIRECTIONAL_CITY = new Set(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw',
  'north', 'south', 'east', 'west', 'northeast', 'northwest', 'southeast', 'southwest']);
function canonicalizeRouteTokens(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const pair = ROUTE_PAIR_REWRITES.find(([[a1, a2]]) => tokens[i] === a1 && tokens[i + 1] === a2);
    if (pair) {
      out.push(pair[1]);
      i += 1;
      continue;
    }
    out.push(ROUTE_SINGLE_REWRITES[tokens[i]] || tokens[i]);
  }
  return out;
}

// A unit-FIRST address ("Unit 7, 123 Main St, …") is the same street as
// its street-first form ("123 Main St Unit 7") — comparing the raw
// segments made the reorder read as a DIFFERENT property, and the
// cross-property fence then discarded the call's tenancy and stated unit
// area (codex r63 P1). Mirrors the r41/r57 leading-designator rules: only
// a recognized designator segment followed by a digit-leading street may
// reorder (no FL city starts with a digit).
const LEADING_UNIT_SEGMENT_RE = /^(?:(?:unit|apt|apartment|ste|suite)\s*#?\s*[\w-]+|#\s*\w+)$/i;
// The comma-free "Apt 4 at 123 Main St" form is expressly supported by
// hasPrimaryStreetNumber, so it must canonicalize here too (codex r64 P1),
// and so must the bare-whitespace "Unit 7 123 Main St" / "#12 900 Bayview
// Ter" forms the subpremise signal accepts (codex r65 P1) — the designator
// token cannot contain a space, so the split lands where the digit-leading
// street begins.
const LEADING_UNIT_AT_RE = /^\s*((?:unit|apt|apartment|ste|suite)\s*#?\s*[\w-]+|#\s*\w+)\s+at\s+(\d.*)$/i;
const LEADING_UNIT_SPACE_RE = /^\s*((?:unit|apt|apartment|ste|suite)\s*#?\s*[\w-]+|#\s*\w+)\s+(\d.*)$/i;

function canonicalizeLeadingUnit(s) {
  const str = String(s || '');
  const parts = str.split(',');
  const first = parts[0].trim();
  const inline = first.match(LEADING_UNIT_AT_RE) || first.match(LEADING_UNIT_SPACE_RE);
  if (inline) {
    return [`${inline[2].trim()} ${inline[1].trim()}`, ...parts.slice(1)].join(', ');
  }
  if (parts.length < 2) return str;
  const second = (parts[1] || '').trim();
  if (LEADING_UNIT_SEGMENT_RE.test(first) && /^\d/.test(second)) {
    return [`${second} ${first}`, ...parts.slice(2)].join(', ');
  }
  return str;
}

// The comparator's own parse of one address: the normalized street line
// (house number + street, aliases applied), the unit key, the ZIP-5 and the
// normalized city. ONE implementation shared by sameStreetAddress and by
// addressPremiseKey (set-wide bucketing), so a bucket key can never disagree
// with the pairwise comparator.
// One address always reads the same, and the duplicate lists read every customer's again and again (the bell asks every
// half minute): about 0.1 ms each, half a second of the server's only thread for 3,000 customers. So answers are kept.
const KEPT_ADDRESSES = 20000;
const keptParts = new Map();
function addressParts(raw) {
  const text = String(raw || '');
  if (keptParts.has(text)) return keptParts.get(text);
  const a = canonicalizeLeadingUnit(text);
  const parsed = parseRawAddress(a);
  const normSegment = (s) => canonicalizeRouteTokens(String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean))
    .map((t) => STREET_TOKEN_ALIASES[t] || t)
    .join(' ');
  const streetAndUnit = (s) => {
    const firstSeg = String(s || '').split(',')[0].trim();
    let line = parsed.line1 || firstSeg;
    // parseRawAddress on a comma-free address treats a leading 5-digit
    // house number as the ZIP and strips it from line1 ("12345 Example
    // Trl" → line1 "Example Trl", zip "12345"). Restore the house number
    // so the bare form compares like-for-like with its ZIP-carrying form —
    // otherwise the same parcel reads as a different street and the
    // duplicate guard is bypassed.
    if (line && !/^\d/.test(line) && /^\d/.test(firstSeg)
      && firstSeg.toLowerCase().endsWith(String(line).toLowerCase())) {
      line = firstSeg;
    }
    // Comma-free NUMBERED ROUTES: the canonical parser splits at the
    // suffix and exiles the route number into city ('123 State Road 64' →
    // line1 '123 State Rd', city '64'). A short pure-number "city" is that
    // route number — re-attach it, it is street, not locality. (A real
    // trailing ZIP lands in .zip, never here; alphabetic cities are
    // untouched. Bare trailing unit numbers shift to the conservative
    // no-match direction, which the duplicate guard tolerates.)
    const parsedCity = String(parsed.city || '').trim();
    if (/^\d{1,4}$/.test(parsedCity)) {
      line = `${line} ${parsedCity}`;
    } else if (BARE_DIRECTIONAL_CITY.has(parsedCity.toLowerCase())) {
      // Comma-free POST-DIRECTIONAL streets get the same treatment: the
      // parser exiles the trailing directional into city ('100 53rd Ave E'
      // → line1 '100 53rd Ave', city 'E'). A "city" that IS a bare
      // directional token is that street's suffix — no FL city is named a
      // lone directional — and leaving it out made '100 53rd Ave E' compare
      // unequal to its own comma-carrying form.
      line = `${line} ${parsedCity}`;
    }
    const split = splitStreetLineUnit(line);
    return {
      street: normSegment(split.street),
      unit: unitLineValueKey(split.unit),
    };
  };
  const { street, unit } = streetAndUnit(a);
  // Last 5-digit token = ZIP — EXCEPT when it is the address's leading
  // house number ("12345 Tamiami Trl" with no real ZIP): treating the house
  // number as a ZIP made the same parcel compare unequal against its stored
  // ZIP-carrying form, bypassing the duplicate guard. A missing ZIP must
  // compare conservatively equal, per the design note below.
  const zipOf = (str0) => {
    const str = String(str0 || '').trim();
    const m = str.match(/\b(\d{5})\b(?!.*\b\d{5}\b)/);
    if (!m) return null;
    if (m.index === 0 && !/^\d{5}$/.test(str)) return null;
    return m[1];
  };
  // Full-city equality, not token overlap — North Port vs Port Charlotte
  // share a token but are different parcels. Parsed cities can carry a
  // formatting-dependent state/ZIP tail ("Bradenton FL 34205" when the last
  // comma is missing) — strip those tokens or the same city compares
  // unequal across formats.
  const cityOf = () => {
    const raw = String(parsed.city || '').trim();
    // A short pure-number "city" is a mis-split route number, and a bare
    // directional "city" is a mis-split post-directional (see the street
    // re-attach above) — never localities; comparing either against the
    // other side's real city would reject the same parcel.
    if (/^\d{1,4}$/.test(raw)) return '';
    if (BARE_DIRECTIONAL_CITY.has(raw.toLowerCase())) return '';
    return normSegment(raw)
      .split(' ')
      .filter(Boolean)
      .filter((t) => t !== 'fl' && t !== 'florida' && !/^\d{5}(\d{4})?$/.test(t))
      .join(' ');
  };
  const parts = Object.freeze({ street, unit, zip: zipOf(a), city: cityOf() });
  if (keptParts.size >= KEPT_ADDRESSES) keptParts.clear();
  keptParts.set(text, parts);
  return parts;
}

// Set-wide bucketing key: house number + normalized street line + unit key,
// from the SAME parse the comparator uses. Two addresses that
// sameStreetAddress(..., { requireExactUnit: true }) calls the same premise
// always share this key (street equality and unit equality are both
// required by the comparator; ZIP and city only ever disagree-to-reject, so
// they stay out of the key and are confirmed pairwise). null = no street.
function addressPremiseKey(raw) {
  const { street, unit } = addressParts(raw);
  return street ? `${street}|${unit || ''}` : null;
}

// The comparator's own unit key for one address ('' when it names no unit).
function addressUnitKey(raw) {
  return addressParts(raw).unit || '';
}

function sameStreetAddress(rawA, rawB, { requireExactUnit = false, requireNamedUnit = false } = {}) {
  const aa = addressParts(rawA);
  const bb = addressParts(rawB);
  const [na, nb] = [aa.street, bb.street];
  if (!na || !nb || na !== nb) return false;
  // Property credentials are scoped to the exact priced unit: a building-
  // level lookup cannot authenticate an apartment/suite measurement, and a
  // credential for Apt A cannot authenticate Apt B. Duplicate detection uses
  // the default conservative mode below because one missing unit is not proof
  // that two active-service records are different properties.
  // requireNamedUnit is the stronger form, for a caller AUTHENTICATING a
  // unit rather than merely separating two of them: a unit credential needs
  // an actual unit to be scoped TO, and two addresses that both lack a unit
  // ID authenticate nothing — a building-level saved measurement would
  // otherwise compare "exactly equal" to an apartment quote that never
  // stated its unit, because unit-less === unit-less (codex pre-push r20
  // P1). Duplicate detection and re-gather decisions keep the conservative
  // default; only an explicit opt-in gets this.
  if (requireNamedUnit && !(aa.unit && bb.unit)) return false;
  if ((requireExactUnit || requireNamedUnit) && aa.unit !== bb.unit) return false;
  // A known-vs-unknown unit remains a possible duplicate and therefore
  // compares equal conservatively. Only two explicit, different unit IDs are
  // proven separate service addresses.
  if (aa.unit && bb.unit && aa.unit !== bb.unit) return false;
  if (aa.zip && bb.zip && aa.zip !== bb.zip) return false;
  if (aa.city && bb.city && aa.city !== bb.city) return false;
  return true;
}

// Did the final address merely COMPLETE a numberless gathered street
// ("62nd Avenue East" → "4801 62nd Avenue East")? sameStreetAddress
// compares whole street lines, so supplying the missing house number reads
// as a different street, and the cross-property fence then discarded the
// call's tenancy/type/stated measurements for what is the SAME property
// corrected (codex r56 P1). True only when the gathered line has NO
// primary street number (the r41 rule: ordinal names like "62nd" don't
// count as numbers), the final one DOES, and the final line minus that
// number street-matches the gathered line. A correction that changes the
// street TEXT itself still fences — conservative direction.
const PRIMARY_STREET_NUMBER_RE = /^\s*\d+[a-z]?(?:[-/]\w+)?\s+\S/i;

function addressCompletesGatheredStreet(finalAddress, gatheredAddress) {
  // A leading unit rides along with a completion ("Unit 7, 62nd Avenue
  // East" → "Unit 7, 4801 62nd Avenue East") — canonicalize both sides to
  // street-first so the number test sees the street, not the designator
  // (codex r65 P1); sameStreetAddress below still compares the units.
  const gatheredCanonical = canonicalizeLeadingUnit(gatheredAddress);
  const gatheredFirst = String(gatheredCanonical || '').split(',')[0].trim();
  const finalStr = canonicalizeLeadingUnit(String(finalAddress || '').trim());
  if (!gatheredFirst || !finalStr) return false;
  if (PRIMARY_STREET_NUMBER_RE.test(gatheredFirst)) return false; // gathered already numbered
  if (!PRIMARY_STREET_NUMBER_RE.test(finalStr)) return false; // final supplies no number either
  const withoutNumber = finalStr.replace(/^\s*\d+[a-z]?(?:[-/]\w+)?\s+/i, '');
  return withoutNumber !== finalStr && sameStreetAddress(withoutNumber, gatheredCanonical);
}

module.exports = {
  sameStreetAddress,
  addressPremiseKey,
  addressUnitKey,
  addressAddsLocality,
  addressCompletesGatheredStreet,
  STREET_TOKEN_ALIASES,
  // Shared so street-key builders (scope-guards burst dedup) cut route
  // spellings identically to how this module compares them.
  canonicalizeRouteTokens,
  // Shared so the customers-at-address prefilter (customer-address-match.js)
  // reads the house number from the same street-first form this module
  // compares ("Unit 7, 123 Main St" → "123 Main St Unit 7").
  canonicalizeLeadingUnit,
};
