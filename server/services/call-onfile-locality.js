'use strict';

// Single-property on-file locality & landmark restatement guards (Phase 0).
const { sharedAddressResolverLive } = require('../config/feature-gates');
const { LEAD_PIPELINE_STAGES } = require('../utils/call-lead-customer-gate');
const { swflCitiesCorroborate } = require('./address-validation/shared-resolver');

const lowerTrim = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

// Shared eligibility for server-validated addressOnly trust across live AND
// replay passes (owner 2026-12-18 "go all", Phase 0): new_lead keeps its
// existing contract; other open prospect stages (contacted, quoted, follow_up,
// etc.) qualify only when single-property residential (excluding realtors,
// landlords, property managers, commercial/HOA, and multi-property phones).
const OPEN_PROSPECT_ONFILE_ALLOWED_ROLES = new Set([
  'owner', 'homeowner', 'resident', 'spouse', 'spouse_partner', 'tenant', 'family_member', 'self', 'customer',
]);
const OPEN_PROSPECT_ONFILE_ALLOWED_PROP_TYPES = new Set([
  'single_family', 'townhouse', 'condo', 'duplex', 'mobile_home', 'manufactured_home', 'residential',
]);
const NON_PRIMARY_OCCUPANCIES = new Set([
  'rental_investment', 'rental', 'vacation', 'seasonal', 'vacant', 'investment', 'secondary', 'commercial', 'hoa_common_area', 'vacant_investment',
]);
const ONFILE_BLOCKING_EXTRACTION_FLAGS = new Set([
  'multi_property_call', 'on_file_house_number_conflict',
]);

// A second home we already quoted: the caller's only property, with their open
// estimate(s) at that same saved address (noteOpenEstimateOnFile). "This is an
// alternate residence" then describes the saved address, not another one (owner
// 2026-12-29). Rentals, vacant, commercial and HOA places still hold.
const QUOTED_HOME_OCCUPANCIES = new Set(['', 'unknown', 'owner_occupied', 'seasonal', 'vacation', 'secondary']);

function isQuotedSecondHome(prop, known) {
  return known?.openEstimateOnFile === true
    && QUOTED_HOME_OCCUPANCIES.has(lowerTrim(prop.service_address_occupancy));
}

function hasNonPrimaryPropertyEvidence(prop, known = null) {
  if (!prop || typeof prop !== 'object' || isQuotedSecondHome(prop, known)) return false;
  return prop.service_address_is_primary_residence === false
    || NON_PRIMARY_OCCUPANCIES.has(lowerTrim(prop.service_address_occupancy));
}

function isOpenProspectForOnFileAddressTrust(knownCaller, extraction = null) {
  if (!knownCaller || knownCaller.addressTrusted || knownCaller.sharedPhoneAmbiguous) return false;
  const stage = lowerTrim(knownCaller.pipelineStage);
  if (!LEAD_PIPELINE_STAGES.has(stage)) return false;
  if (stage === 'new_lead') return true;
  const ex = extraction || {};
  const prop = ex.property || {};
  const eligible = [
    ex.scheduling?.status === 'confirmed',
    ex.caller?.caller_id_disclaimed !== true,
    Number(knownCaller.propertyCount) === 1,
    OPEN_PROSPECT_ONFILE_ALLOWED_ROLES.has(lowerTrim(ex.caller?.relationship_to_property)),
    OPEN_PROSPECT_ONFILE_ALLOWED_PROP_TYPES.has(lowerTrim(prop.property_type)),
    prop.hoa_common_area_service !== true,
    !hasNonPrimaryPropertyEvidence(prop, knownCaller),
  ];
  return eligible.every(Boolean);
}

/**
 * Marks a lead whose open (sent or viewed) estimates are all for their one saved
 * address. Unknown counts, a shared phone or a failed read leave it unmarked.
 */
async function noteOpenEstimateOnFile(conn, summary, customer) {
  const eligible = LEAD_PIPELINE_STAGES.has(lowerTrim(summary?.pipelineStage))
    && summary.sharedPhoneAmbiguous === false && summary.propertyCount === 1 && summary.addressLine1;
  if (!eligible) return summary;
  try {
    const { estimateQuotesCustomerAddress } = require('./estimate-property-linkage');
    const open = await conn('estimates').where({ customer_id: customer.id }).whereIn('status', ['sent', 'viewed'])
      .whereNull('archived_at')
      .where((qb) => qb.whereNull('expires_at').orWhere('expires_at', '>', new Date()))
      .select('address');
    summary.openEstimateOnFile = open.length > 0
      && open.every((e) => lowerTrim(e.address) !== '' && estimateQuotesCustomerAddress(e.address, customer));
  } catch {
    summary.openEstimateOnFile = false;
  }
  return summary;
}

const OTHER_HOME_CUE_RE = /\b(?:(?:new|other|another|second|different|investment|vacation)\s+(?:house|home|place|property|condo|unit|building|address)|moved|moving|rental|renting|my\s+(?:mom|mother|dad|father|daughter|son|brother|sister|grandmother|grandfather)'?s)\b/i;
const THIRD_PARTY_ONFILE_BLOCK_ROLES = new Set([
  'realtor', 'real_estate_agent', 'listing_agent', 'property_manager', 'landlord',
]);
const LANDMARK_PREPOSITION_RE = /\b(?:near|next\s+to|close\s+to|right\s+by|by\s+the|around\s+the|behind|across\s+from|off\s+of|off\s+the|out\s+in|side\s+of\s+town|golf\s+course|country\s+club)\b/i;
const RAW_STREET_SUFFIX_RE = /\b(?:st|street|rd|road|ave|avenue|dr|drive|ln|lane|ct|court|blvd|boulevard|cir|circle|way|pl|place|trl|trail|ter|terrace|pkwy|parkway|cv|cove|loop|pass|run|hwy|highway|sr|cr)\b/i;
const RAW_UNIT_TOKEN_RE = /\b(?:apt|apartment|unit|ste|suite|bldg|building|lot|spc|space|trlr|rm|room)\b|#/i;
const ADDRESS_NEGATION_RE = /\b(?:not|isn'?t|aren'?t|wasn'?t|weren'?t|wrong|different|no\s+longer)\b/i;
const IN_PLACE_PHRASE_RE = /\bin\s+([a-z][a-z\s'-]{1,28}?)(?=\s*(?:,|\.|;|\b(?:fl|florida|near|next|close|right|by|around|behind|across|off|out|\d{5})\b|$))/gi;
const GENERIC_IN_PLACE_WORDS = new Set([
  'town', 'the', 'my', 'our', 'a', 'an', 'back', 'front', 'area', 'neighborhood',
  'community', 'florida', 'fl', 'manatee', 'sarasota', 'charlotte', 'county',
]);
const GENERIC_LEAD_WORDS = new Set(['the', 'my', 'our', 'a', 'an']);

const SWFL_CITY_NAMES = [
  'bradenton', 'bradenton beach', 'lakewood ranch', 'parrish', 'palmetto', 'ellenton',
  'cortez', 'sarasota', 'venice', 'south venice', 'venice gardens', 'nokomis', 'osprey',
  'laurel', 'englewood', 'north port', 'port charlotte', 'punta gorda', 'anna maria',
  'holmes beach', 'longboat key', 'siesta key', 'lido key', 'bird key', 'casey key',
  'myakka city', 'myakka', 'duette', 'oneco', 'samoset', 'tallevast', 'bayshore gardens',
  'whitfield', 'terra ceia', 'rubonia', 'palmer ranch', 'university park', 'fruitville',
  'bee ridge', 'gulf gate', 'kensington park', 'desoto lakes', 'rotunda', 'rotonda west',
  'babcock ranch', 'lake suzy', 'arcadia', 'warm mineral springs', 'ruskin', 'apollo beach',
  'sun city center', 'wimauma', 'riverview', 'gibsonton', 'brandon', 'valrico', 'lithia',
  'tampa', 'st pete', 'st petersburg', 'clearwater', 'miami', 'miami beach', 'orlando',
  'jacksonville', 'fort lauderdale', 'west palm beach', 'palm beach', 'naples', 'fort myers',
  'cape coral', 'tallahassee', 'gainesville', 'ocala', 'lakeland', 'daytona', 'daytona beach',
  'pensacola', 'boca raton', 'key west', 'st augustine', 'melbourne', 'kissimmee',
];

const cityKey = (v) => String(v || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();

function localityCitiesAgree(spoken, savedCity, savedZip, allowAlias) {
  return Boolean(spoken && savedCity) && (spoken === savedCity || (allowAlias && swflCitiesCorroborate(spoken, savedCity, savedZip)));
}

function blocksOnFileTrust(extraction, sa, knownCustomer, isMultiHouseAddress) {
  const known = knownCustomer || {};
  const ex = extraction || {};
  const caller = ex.caller || {};
  const prop = ex.property || {};
  const role = lowerTrim(caller.relationship_to_property);
  const extraProps = Array.isArray(prop.additional_properties) ? prop.additional_properties : [];
  const exFlags = Array.isArray(ex.triage_flags) ? ex.triage_flags : [];
  const hardBlocks = [
    known.sharedPhoneAmbiguous === true,
    caller.caller_id_disclaimed === true,
    THIRD_PARTY_ONFILE_BLOCK_ROLES.has(role),
    extraProps.length > 0,
    hasNonPrimaryPropertyEvidence(prop, known),
    exFlags.some((f) => ONFILE_BLOCKING_EXTRACTION_FLAGS.has(f)),
  ];
  if (hardBlocks.some(Boolean)) return true;
  if (!sharedAddressResolverLive()) return false;
  return [
    Number(known.propertyCount) > 1,
    isMultiHouseAddress(sa.street_line_1),
    isMultiHouseAddress(sa.raw_text),
    Boolean(sa.raw_text && OTHER_HOME_CUE_RE.test(String(sa.raw_text))),
  ].some(Boolean);
}

function rawContainsConflictingSwflCity(raw, savedCity, savedZip, allowAlias) {
  const padded = ` ${cityKey(raw)} `;
  if (padded === '  ') return false;
  return SWFL_CITY_NAMES.some((name) => padded.includes(` ${name} `) && !localityCitiesAgree(name, savedCity, savedZip, allowAlias));
}

function rawContainsConflictingInPlace(raw, savedCity, savedZip, allowAlias) {
  const text = String(raw || '').toLowerCase();
  IN_PLACE_PHRASE_RE.lastIndex = 0;
  let match;
  while ((match = IN_PLACE_PHRASE_RE.exec(text)) !== null) {
    const place = cityKey(match[1]);
    if (!place || GENERIC_IN_PLACE_WORDS.has(place) || GENERIC_LEAD_WORDS.has(place.split(' ')[0])) continue;
    if (!localityCitiesAgree(place, savedCity, savedZip, allowAlias)) return true;
  }
  return false;
}

const PREFIX_FILLER_RE = /\b(?:i'?m|we'?re|it'?s|this\s+is|located|over|right|just|like|in|at|on|the|area|zip|code|fl|florida)\b/gi;

function landmarkPrefixIsPureAgreeingLocality(prefix, savedCity, savedZip, allowAlias) {
  const cleaned = String(prefix || '')
    .replace(PREFIX_FILLER_RE, ' ')
    .replace(/[^a-z0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return true;
  const withoutZip = savedZip ? cleaned.replace(new RegExp(`\\b${savedZip}(?:\\s+\\d{4})?\\b`, 'g'), ' ').trim() : cleaned;
  if (!withoutZip) return true;
  return localityCitiesAgree(cityKey(withoutZip), savedCity, savedZip, allowAlias);
}

const LANDMARK_TAIL_BLOCK_RE = /[,;]|\b(?:on|at|off|past|corner\s+of|intersection\s+of|live\s+on|address\s+is|street\s+is)\b/i;
const LANDMARK_NOUN_RE = /\b(?:golf\s+course|country\s+club|club|lake|park|bridge|bay|beach|island|school|hospital|mall|plaza|airport|marina|river|trail|preserve|academy|campus|side\s+of\s+town|end\s+of\s+town|area)\b/i;
const ARTICLE_OR_FILLER_LEAD_RE = /^(?:like\s+)?(?:the|a|an|my|our|this|that)\b/i;
const MAX_LANDMARK_LEAD_WORDS = 6;

function landmarkLeadWordsAllowed(leadPhrase, savedCity, savedZip, allowAlias) {
  const trimmed = String(leadPhrase || '').trim();
  if (!trimmed) return true;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length > MAX_LANDMARK_LEAD_WORDS) return false;
  if (ARTICLE_OR_FILLER_LEAD_RE.test(trimmed)) return true;
  return localityCitiesAgree(cityKey(trimmed), savedCity, savedZip, allowAlias);
}

function isSupportedLandmarkTail(tail, matchedPrep, savedCity, savedZip, allowAlias) {
  const after = String(tail || '').trim();
  if (LANDMARK_TAIL_BLOCK_RE.test(after)) return false;
  if (after && landmarkPrefixIsPureAgreeingLocality(after, savedCity, savedZip, allowAlias)) return true;
  if (LANDMARK_NOUN_RE.test(String(matchedPrep || ''))) {
    return !after;
  }
  const nounMatch = LANDMARK_NOUN_RE.exec(after);
  if (!nounMatch) return false;
  const leadPhrase = after.slice(0, nounMatch.index).trim();
  const fullPhrase = after.slice(0, nounMatch.index + nounMatch[0].length).trim();
  const leadOk = landmarkLeadWordsAllowed(leadPhrase, savedCity, savedZip, allowAlias)
    || localityCitiesAgree(cityKey(fullPhrase), savedCity, savedZip, allowAlias);
  if (!leadOk) return false;
  const remainder = after.slice(nounMatch.index + nounMatch[0].length).trim();
  return !remainder || landmarkPrefixIsPureAgreeingLocality(remainder, savedCity, savedZip, allowAlias);
}

function rawIsSinglePropertyLandmarkLocality({ raw, sa, savedCity, savedZip, allowAlias, structured, units, hasPositiveLocality }) {
  const landmarkMatch = allowAlias && raw && hasPositiveLocality ? LANDMARK_PREPOSITION_RE.exec(raw) : null;
  if (!landmarkMatch) return false;
  const tail = raw.slice(landmarkMatch.index + landmarkMatch[0].length);
  const disqualifiers = [
    structured.length > 0,
    units.length > 0,
    Boolean(String(sa.subdivision_or_community || '').trim()),
    ADDRESS_NEGATION_RE.test(raw),
    !landmarkPrefixIsPureAgreeingLocality(raw.slice(0, landmarkMatch.index), savedCity, savedZip, allowAlias),
    !isSupportedLandmarkTail(tail, landmarkMatch[0], savedCity, savedZip, allowAlias),
    RAW_STREET_SUFFIX_RE.test(raw),
    RAW_UNIT_TOKEN_RE.test(raw),
    (String(raw).match(/\d+(?:-\d{4})?/g) || []).some((tok) => !savedZip || tok.replace(/-\d{4}$/, '') !== savedZip),
    rawContainsConflictingSwflCity(raw, savedCity, savedZip, allowAlias),
    rawContainsConflictingInPlace(raw, savedCity, savedZip, allowAlias),
  ];
  return !disqualifiers.some(Boolean);
}

const nonBlankText = (v) => typeof v === 'string' && v.trim().length > 0;
const LOCALITY_RESOLVE_BLOCK_FLAGS = new Set(['multi_property_call', 'caller_not_authorized', 'second_service_address']);

function parseMaybeJson(v) {
  if (!v) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

const orNull = (v) => (v == null ? null : v);

function buildLocalityContextFromExtraction(callEx, sharedPhoneAmbiguous = null) {
  const ex = callEx || {};
  const prop = ex.property || {};
  const sa = prop.service_address || {};
  const caller = ex.caller || {};
  return {
    caller_role: orNull(caller.relationship_to_property),
    caller_id_disclaimed: orNull(caller.caller_id_disclaimed),
    state: orNull(sa.state),
    subdivision_or_community: orNull(sa.subdivision_or_community),
    service_address_occupancy: orNull(prop.service_address_occupancy),
    service_address_is_primary_residence: orNull(prop.service_address_is_primary_residence),
    additional_properties_count: Array.isArray(prop.additional_properties) ? prop.additional_properties.length : 0,
    triage_flags: Array.isArray(ex.triage_flags) ? ex.triage_flags : [],
    shared_phone_ambiguous: orNull(sharedPhoneAmbiguous),
  };
}

function filingLocalityContext(item, callEx) {
  const payload = parseMaybeJson(item.payload) || {};
  if (payload.locality_context && typeof payload.locality_context === 'object') {
    return { ctx: payload.locality_context, fromSnapshot: true };
  }
  return { fromSnapshot: false, ctx: buildLocalityContextFromExtraction(callEx, null) };
}

function callReprocessedAfterCard(aiVal, item) {
  const genAt = Date.parse(aiVal?.generated_at || '');
  const filedAt = Date.parse(item?.created_at || '');
  return Number.isFinite(genAt) && Number.isFinite(filedAt) && genAt > filedAt + 60 * 1000;
}

function buildSyntheticLocalityExtraction(snap, ctx) {
  return {
    caller: { relationship_to_property: ctx.caller_role, caller_id_disclaimed: ctx.caller_id_disclaimed },
    triage_flags: ctx.triage_flags,
    property: {
      service_address: {
        ...snap,
        state: snap.state ?? ctx.state ?? null,
        subdivision_or_community: ctx.subdivision_or_community,
      },
      service_address_occupancy: ctx.service_address_occupancy,
      service_address_is_primary_residence: ctx.service_address_is_primary_residence,
      additional_properties: ctx.additional_properties_count > 0 ? [{}] : [],
    },
  };
}

function isProvenSinglePropertyLocality(aiVal, ctx, singleProperty, fromSnapshot) {
  if (!aiVal || typeof aiVal !== 'object') return false;
  const propCount = aiVal.known_caller_property_count;
  const flags = Array.isArray(ctx.triage_flags) ? ctx.triage_flags : [];
  const sharedPhoneSafe = fromSnapshot
    ? ctx.shared_phone_ambiguous === false
    : aiVal.known_caller_shared_phone === false;
  return [
    sharedPhoneSafe,
    aiVal.known_caller_shared_phone === false,
    ctx.caller_id_disclaimed !== true,
    singleProperty === true,
    !(Number.isFinite(propCount) && propCount > 1),
    Number(ctx.additional_properties_count || 0) === 0,
    !flags.some((f) => LOCALITY_RESOLVE_BLOCK_FLAGS.has(f)),
  ].every(Boolean);
}

function addressSnapshotRestatesOnFileLocality(item, snap, onFile, { singleProperty = false } = {}) {
  const callEx = parseMaybeJson(item.call_extraction);
  const aiVal = parseMaybeJson(item.call_ai_validation);
  if (!onFile?.address_line1 || !snap || typeof snap !== 'object') return false;
  const { ctx, fromSnapshot } = filingLocalityContext(item, callEx);
  if (!fromSnapshot && (!callEx || typeof callEx !== 'object' || callReprocessedAfterCard(aiVal, item))) return false;
  const hasLocalityText = [snap.city, snap.postal_code, snap.raw_text].some(nonBlankText);
  const hasStreetOrSub = [snap.street_line_1, snap.street_line_2, ctx.subdivision_or_community].some(nonBlankText);
  if (!hasLocalityText || hasStreetOrSub || !isProvenSinglePropertyLocality(aiVal, ctx, singleProperty, fromSnapshot)) return false;
  const { statesNewAddress } = require('./call-triage-flags');
  return !statesNewAddress(buildSyntheticLocalityExtraction(snap, ctx), {
    hasAddress: true,
    addressLine1: onFile.address_line1,
    addressLine2: onFile.address_line2,
    addressCity: onFile.city,
    addressZip: onFile.zip,
    propertyCount: 1,
  });
}

module.exports = {
  localityCitiesAgree,
  blocksOnFileTrust,
  rawIsSinglePropertyLandmarkLocality,
  isOpenProspectForOnFileAddressTrust,
  noteOpenEstimateOnFile,
  buildLocalityContextFromExtraction,
  addressSnapshotRestatesOnFileLocality,
};
