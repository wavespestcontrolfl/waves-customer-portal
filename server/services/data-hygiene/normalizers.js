const {
  normalizeEmail,
  normalizePhoneToE164,
  properCaseName,
  collapseWhitespace,
} = require('../../utils/contact-normalize');
const { addressKey, streetKey, normalizeZip } = require('../customer-properties');
const { effectiveServiceAddress } = require('../stamped-address');
const { TWO_TREATMENT_PACKAGE_KEYS } = require('../typed-followup-obligation');

const RULE_VERSION = '1';

const US_STATES = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA',
  colorado: 'CO', connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA',
  kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD',
  massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS',
  missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV',
  'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM',
  'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH',
  oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI',
  'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX',
  utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA',
  'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
  district_of_columbia: 'DC', 'district of columbia': 'DC',
};

const US_STATE_ABBREVIATIONS = new Set(Object.values(US_STATES));

const ZIP3_RANGES = {
  AK: [[995, 999]],
  AL: [[350, 369]],
  AR: [[716, 729]],
  AZ: [[850, 865]],
  CA: [[900, 961]],
  CO: [[800, 816]],
  CT: [[60, 69]],
  // 201 is VA (not DC) — USPS exception carved out (codex #3413 r24) so
  // stateForZip and zipMatchesState agree on the exceptional prefixes.
  // 569 (Parcel Return Service) is DC — USPS exception (codex #3413 r25).
  DC: [[200, 200], [202, 205], [569, 569]],
  DE: [[197, 199]],
  // 340 is military AA (APO/FPO), not Florida — carved out (codex #3413
  // r25) so an omitted-state correction never writes FL for it.
  FL: [[320, 339], [341, 349]],
  GA: [[300, 319], [398, 399]],
  HI: [[967, 968]],
  IA: [[500, 528]],
  ID: [[832, 838]],
  IL: [[600, 629]],
  IN: [[460, 479]],
  KS: [[660, 679]],
  KY: [[400, 427]],
  LA: [[700, 714]],
  // 055 (Andover IRS) is MA — USPS exception (codex #3413 r25).
  MA: [[10, 27], [55, 55]],
  MD: [[206, 219]],
  ME: [[39, 49]],
  MI: [[480, 499]],
  MN: [[550, 567]],
  MO: [[630, 658]],
  MS: [[386, 397]],
  MT: [[590, 599]],
  NC: [[270, 289]],
  ND: [[580, 588]],
  NE: [[680, 693]],
  NH: [[30, 38]],
  NJ: [[70, 89]],
  NM: [[870, 884]],
  NV: [[889, 898]],
  NY: [[5, 5], [100, 149]],
  OH: [[430, 459]],
  // 733 (Austin) is TX — USPS exception (codex #3413 r24).
  OK: [[730, 732], [734, 749]],
  OR: [[970, 979]],
  PA: [[150, 196]],
  RI: [[28, 29]],
  SC: [[290, 299]],
  SD: [[570, 577]],
  TN: [[370, 385]],
  // 733 (Austin) and 885 (El Paso overflow) are TX — USPS exceptions
  // (codex #3413 r24).
  TX: [[733, 733], [750, 799], [885, 885]],
  UT: [[840, 847]],
  VA: [[201, 201], [220, 246]],
  VT: [[50, 54], [56, 59]],
  WA: [[980, 994]],
  WI: [[530, 549]],
  WV: [[247, 268]],
  WY: [[820, 831]],
};

function proposal(field, currentValue, proposedValue, extra = {}) {
  return {
    rule_version: RULE_VERSION,
    field,
    current_value: currentValue,
    proposed_value: proposedValue,
    source: 'normalization',
    confidence: extra.confidence,
    tier: extra.tier,
    evidence: extra.evidence || {},
    rule_id: extra.rule_id,
  };
}

function emailLowercaseTrim(field, value) {
  if (value === null || value === undefined) return null;
  const current = String(value);
  if (!current.trim()) return null;

  const proposed = normalizeEmail(current);
  if (proposed === current) return null;

  const exclusions = emailAutoApplyExclusions(current, proposed);
  return proposal(field, current, proposed, {
    rule_id: 'email.lowercase_trim',
    confidence: exclusions.length ? 0.880 : 0.990,
    tier: 'high',
    evidence: {
      auto_apply_eligible: exclusions.length === 0,
      auto_apply_exclusions: exclusions,
    },
  });
}

function emailAutoApplyExclusions(current, proposed) {
  const exclusions = [];
  const shape = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  if (current.includes('"')) exclusions.push('quoted_local_part');
  if (!/^[\x00-\x7F]+$/.test(current)) exclusions.push('non_ascii');
  if (!shape.test(current.trim())) exclusions.push('malformed_original');
  if (!shape.test(proposed)) exclusions.push('malformed_proposed');
  return exclusions;
}

function phoneE164(field, value) {
  if (value === null || value === undefined) return null;
  const current = String(value).trim();
  if (!current) return null;

  const guard = nanpPhoneGuard(current);
  if (!guard.ok) return null;

  const proposed = normalizePhoneToE164(current);
  if (proposed !== guard.e164 || proposed === current) return null;

  return proposal(field, current, proposed, {
    rule_id: 'phone.e164',
    confidence: 0.990,
    tier: 'high',
    evidence: {
      digits_identical: true,
      input_digits: guard.digits,
      normalized_last10: guard.last10,
      auto_apply_eligible: true,
    },
  });
}

function nanpPhoneGuard(value) {
  const lower = value.toLowerCase();
  if (/(^|\s)(ext\.?|x)\s*\d+/.test(lower) || /[*#]/.test(value)) {
    return { ok: false, reason: 'extension_or_control_character' };
  }
  if (/[a-z]/i.test(value)) {
    return { ok: false, reason: 'vanity_or_alpha_phone' };
  }

  const digits = value.replace(/\D/g, '');
  if (value.trim().startsWith('+') && !digits.startsWith('1')) {
    return { ok: false, reason: 'non_nanp_country_code' };
  }

  if (digits.length === 10) {
    return { ok: true, digits, last10: digits, e164: `+1${digits}` };
  }
  if (digits.length === 11 && digits.startsWith('1')) {
    const last10 = digits.slice(1);
    return { ok: true, digits, last10, e164: `+1${last10}` };
  }
  return { ok: false, reason: 'not_10_or_11_nanp_digits' };
}

function nameWhitespaceTrim(field, value) {
  if (value === null || value === undefined) return null;
  const current = String(value);
  if (!current) return null;

  const proposed = collapseWhitespace(current);
  if (proposed === current) return null;
  if (!proposed) return null;

  return proposal(field, current, proposed, {
    rule_id: 'name.whitespace_trim',
    confidence: 0.995,
    tier: 'high',
    evidence: { auto_apply_eligible: true },
  });
}

function nameProperCase(field, value) {
  if (value === null || value === undefined) return null;
  const current = String(value);
  const compact = collapseWhitespace(current);
  if (!compact || compact !== current) return null;
  if (!/^[A-Za-z' -]+$/.test(compact)) return null;

  const proposed = properCaseName(compact);
  if (!proposed || proposed === current) return null;
  const guard = properCaseProposalGuard(field, compact, proposed);
  if (!guard.ok) return null;

  return proposal(field, current, proposed, {
    rule_id: field === 'first_name' ? 'name.proper_case_first' : 'name.proper_case_last',
    confidence: 0.840,
    tier: 'medium',
    evidence: {
      auto_apply_eligible: false,
      reason: 'proper_case_is_proposal_only',
    },
  });
}

function properCaseProposalGuard(field, current, proposed) {
  if (isAllCapsInitials(current)) {
    return { ok: false, reason: 'all_caps_initials' };
  }
  if (!isAllCapsName(current) && hasInternalCapital(current)) {
    return { ok: false, reason: 'existing_internal_capital' };
  }
  if (introducesMacIntracap(field, current, proposed)) {
    return { ok: false, reason: 'mac_intracap_false_positive' };
  }
  return { ok: true };
}

function isAllCapsInitials(value) {
  if (!isAllCapsName(value)) return false;
  const tokens = value.match(/[A-Za-z]+/g) || [];
  return tokens.length > 0 && tokens.every((token) => token.length <= 2);
}

function isAllCapsName(value) {
  const letters = value.replace(/[^A-Za-z]/g, '');
  return !!letters && letters === letters.toUpperCase();
}

function hasInternalCapital(value) {
  return value
    .split(/[\s'-]+/)
    .some((segment) => /[A-Z]/.test(segment.slice(1)));
}

function introducesMacIntracap(field, current, proposed) {
  const currentSegments = nameCaseSegments(current);
  const proposedSegments = nameCaseSegments(proposed);
  return proposedSegments.some((segment, index) => {
    if (!/^Mac[A-Z]/.test(segment)) return false;
    const currentSegment = currentSegments[index] || '';
    return !isExistingMacIntracap(field, currentSegment);
  });
}

function nameCaseSegments(value) {
  return value.split(/\s+/).flatMap((word) => word.split('-'));
}

function isExistingMacIntracap(field, segment) {
  if (/^Mac[A-Z]/.test(segment)) return true;
  return field === 'last_name' && /^MAC[A-Z]/.test(segment);
}

function zipZeroPad(value, stateValue) {
  if (value === null || value === undefined) return null;
  const current = String(value).trim();
  if (!/^\d{4}$/.test(current)) return null;

  const state = normalizeUsState(stateValue);
  if (!state) return null;
  const proposed = `0${current}`;
  if (!zipMatchesState(proposed, state)) return null;

  return proposal('zip', String(value), proposed, {
    rule_id: 'zip.zero_pad_5',
    confidence: 0.990,
    tier: 'high',
    evidence: {
      normalized_state: state,
      zip3: proposed.slice(0, 3),
      auto_apply_eligible: true,
    },
  });
}

function stateNormalize(value) {
  if (value === null || value === undefined) return null;
  const current = String(value).trim();
  if (!current) return null;

  const proposed = normalizeUsState(current);
  if (!proposed || proposed === String(value)) return null;

  return proposal('state', String(value), proposed, {
    rule_id: 'state.normalize_to_us_2letter',
    confidence: 0.990,
    tier: 'high',
    evidence: { auto_apply_eligible: true },
  });
}

function normalizeUsState(value) {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim();
  if (!normalized) return null;

  const upper = normalized.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper) && US_STATE_ABBREVIATIONS.has(upper)) return upper;

  const key = normalized.toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ');
  return US_STATES[key] || null;
}

function zipMatchesState(zip, state) {
  if (!/^\d{5}$/.test(zip)) return false;
  if (ZIP5_EXCEPTIONS[zip]) return ZIP5_EXCEPTIONS[zip] === state;
  const ranges = ZIP3_RANGES[state];
  if (!ranges) return false;
  const zip3 = Number(zip.slice(0, 3));
  return ranges.some(([min, max]) => zip3 >= min && zip3 <= max);
}

// Full-ZIP exceptions that cross a 3-digit range boundary (codex #3413
// r27): individually allocated ZIPs whose prefix belongs to another
// state. Consulted before the prefix ranges by BOTH directions so
// derivation and validation always agree.
const ZIP5_EXCEPTIONS = {
  '06390': 'NY', // Fishers Island, NY inside CT's 060–069
  '83414': 'WY', // Alta, WY inside ID's 832–838
};

// Inverse lookup over the SAME allocation table (codex #3413 r23 — one
// shared ZIP/state authority; the contact-correction lane derives a
// new-address group's state from its ZIP through this). Returns null for
// prefixes the table does not allocate — callers fail closed.
function stateForZip(zip) {
  const digits = String(zip || '').replace(/\D/g, '');
  if (digits.length < 5) return null;
  const exact = ZIP5_EXCEPTIONS[digits.slice(0, 5)];
  if (exact) return exact;
  const zip3 = Number(digits.slice(0, 3));
  for (const [state, ranges] of Object.entries(ZIP3_RANGES)) {
    if (ranges.some(([min, max]) => zip3 >= min && zip3 <= max)) return state;
  }
  return null;
}

function normalizationCandidatesForCustomer(row) {
  const candidates = [];
  add(candidates, nameWhitespaceTrim('first_name', row.first_name));
  add(candidates, nameWhitespaceTrim('last_name', row.last_name));
  add(candidates, nameProperCase('first_name', row.first_name));
  add(candidates, nameProperCase('last_name', row.last_name));
  add(candidates, emailLowercaseTrim('email', row.email));
  add(candidates, phoneE164('phone', row.phone));
  add(candidates, stateNormalize(row.state));
  add(candidates, zipZeroPad(row.zip, row.state));
  return attachTarget(candidates, {
    resource_type: 'customer',
    resource_id: row.id,
    scope_type: 'customer',
    scope_id: row.id,
  });
}

function normalizationCandidatesForCustomerAccount(row) {
  const candidates = [];
  add(candidates, nameWhitespaceTrim('first_name', row.first_name));
  add(candidates, nameWhitespaceTrim('last_name', row.last_name));
  add(candidates, nameProperCase('first_name', row.first_name));
  add(candidates, nameProperCase('last_name', row.last_name));
  add(candidates, emailLowercaseTrim('email', row.email));
  add(candidates, phoneE164('phone', row.phone));
  return attachTarget(candidates, {
    resource_type: 'customer_account',
    resource_id: row.id,
    scope_type: 'customer_account',
    scope_id: row.id,
  });
}

function normalizationCandidatesForReminderContact(row) {
  if (!row || !row.id || !row.customer_id) return [];
  const raw = row.phone_e164;
  if (raw === null || raw === undefined) return [];
  const rawStr = String(raw);
  const trimmed = rawStr.trim();
  if (!trimmed) return [];
  const normalized = normalizePhoneToE164(trimmed);
  if (!normalized || normalized === rawStr) return [];
  if (!nanpPhoneGuard(trimmed, normalized)) return [];
  const normalizedKey = normalized.replace(/\D/g, '').slice(-10);
  // Never mutate phone_key: opt-out lookups (declinedByRecipient) key by phone_key,
  // so only format rows whose existing phone_key already matches the normalized digits.
  if (!row.phone_key || String(row.phone_key) !== normalizedKey) return [];
  const candidate = {
    field: 'phone_e164',
    current_value: rawStr,
    proposed_value: normalized,
    source: 'normalization',
    rule_id: 'phone.e164',
    rule_version: RULE_VERSION,
    confidence: 0.99,
    tier: 'high',
    is_sensitive: false,
    evidence: {
      reason: 'standardize_e164',
      auto_apply_eligible: true,
    },
  };
  return attachTarget([candidate], {
    resource_type: 'customer_reminder_contact',
    resource_id: row.id,
    scope_type: 'customer',
    scope_id: row.customer_id,
  });
}

function visitMatchesPropertyExact(visit, prop) {
  const vStreetRaw = streetKey(visit.service_address_line1);
  const cStreetRaw = streetKey(visit.customer_address_line1);
  // If the visit's stamped street diverges from the customer's main street,
  // never borrow the customer's ZIP onto it.
  if (vStreetRaw && cStreetRaw && vStreetRaw !== cStreetRaw && !normalizeZip(visit.service_address_zip)) {
    return false;
  }
  const eff = effectiveServiceAddress(visit, {
    address_line1: visit.customer_address_line1,
    address_line2: visit.customer_address_line2,
    city: visit.customer_city,
    zip: visit.customer_zip,
  });
  const vStreet = streetKey(eff.line1);
  const pStreet = streetKey(prop.address_line1);
  if (!vStreet || !pStreet) return false;
  const vZip = normalizeZip(eff.zip);
  const pZip = normalizeZip(prop.zip);
  if (!vZip || !pZip || vZip !== pZip) return false;
  const vKey = addressKey({
    address_line1: eff.line1,
    address_line2: eff.line2,
    city: eff.city,
    zip: vZip,
  });
  const pKey = addressKey({
    address_line1: prop.address_line1,
    address_line2: prop.address_line2,
    city: prop.city,
    zip: pZip,
  });
  return Boolean(vKey) && vKey === pKey;
}

// estimates.address is one formatted string ("17005 1st Dr E, Bradenton, FL
// 34212, USA"): street is the first segment, ZIP the last 5-digit group after it.
function parseQuoteAddress(raw) {
  const parts = String(raw || '').split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const zips = [...parts.slice(1).join(' ').matchAll(/\b(\d{5})(?:-\d{4})?\b/g)];
  if (!zips.length) return null;
  return { line1: parts[0], zip: zips[zips.length - 1][1] };
}

// A quote-booked visit is born with no street of its own (so a second-home quote
// can never ride the customer's main address). It may only join the customer's
// SOLE active property when the quote's OWN street + ZIP say exactly that house.
function findQuoteAddressMatch({ visit, properties }) {
  if (properties.length !== 1) return null;
  const quote = parseQuoteAddress(visit.quote_address);
  if (!quote) return null;
  const [property] = properties;
  const quoteZip = normalizeZip(quote.zip);
  const propertyZip = normalizeZip(property.zip);
  if (!streetKey(quote.line1) || !quoteZip || quoteZip !== propertyZip) return null;
  // addressKey keeps unit identity (inline "Apt 4" == line2 "Unit 4"), so a
  // quote for one unit never links to a different unit or a unit-less property.
  const quoteKey = addressKey({ address_line1: quote.line1, address_line2: null, city: '', zip: quoteZip });
  const propertyKey = addressKey({ address_line1: property.address_line1, address_line2: property.address_line2, city: '', zip: propertyZip });
  if (!quoteKey || quoteKey !== propertyKey) return null;
  return { property, match_kind: 'quote_address_sole_property' };
}

function findExactPropertyMatch({ visit, properties = [], hasSecondAddressHold = false }) {
  if (!visit || visit.property_id || hasSecondAddressHold || !properties.length) return null;
  const hasVisitAddr = Boolean(String(visit.service_address_line1 || '').trim());
  if (!hasVisitAddr) {
    // Mirror anchorSoleProperty: never link partial stamps (line2/city/state/zip
    // without street) to a sole property.
    if (String(visit.service_address_line2 || '').trim()
      || String(visit.service_address_city || '').trim()
      || String(visit.service_address_state || '').trim()
      || String(visit.service_address_zip || '').trim()) {
      return null;
    }
    // Estimate-created unstamped visits never take the blind sole-property
    // fallback; they need the quote's own address to match exactly.
    if (visit.source_estimate_id) return findQuoteAddressMatch({ visit, properties });
    return properties.length === 1
      ? { property: properties[0], match_kind: 'single_property_blank_visit_addr' }
      : null;
  }
  const matches = properties.filter((p) => visitMatchesPropertyExact(visit, p));
  return matches.length === 1
    ? { property: matches[0], match_kind: 'exact_address' }
    : null;
}

function buildPropertyLinkCandidate({ visit, properties, hasSecondAddressHold }) {
  const matched = findExactPropertyMatch({ visit, properties, hasSecondAddressHold });
  if (!matched) return null;
  return {
    rule_id: 'visit_property_link_exact',
    rule_version: RULE_VERSION,
    source: 'normalization',
    field: 'property_id',
    current_value: null,
    proposed_value: String(matched.property.id),
    confidence: 0.99,
    tier: 'high',
    is_sensitive: false,
    evidence: {
      auto_apply_eligible: true,
      match_kind: matched.match_kind,
    },
  };
}

function buildFollowupZeroCandidate({
  visit,
  serviceKey,
  hasActiveInvoice = false,
  hasAddons = false,
}) {
  if (!visit || visit.followup_included !== true) return null;
  const price = Number(visit.estimated_price);
  if (!Number.isFinite(price) || price <= 0) return null;
  if (!serviceKey || !TWO_TREATMENT_PACKAGE_KEYS.has(serviceKey)) return null;
  if (hasActiveInvoice || hasAddons || Number(visit.prepaid_amount) > 0 || visit.annual_prepay_term_id) return null;
  return {
    rule_id: 'included_followup_zero_price',
    rule_version: RULE_VERSION,
    source: 'normalization',
    field: 'estimated_price',
    current_value: String(visit.estimated_price),
    proposed_value: '0.00',
    confidence: 0.99,
    tier: 'high',
    is_sensitive: false,
    evidence: {
      auto_apply_eligible: true,
      service_key: serviceKey,
    },
  };
}

function normalizationCandidatesForScheduledService({
  visit,
  properties = [],
  hasSecondAddressHold = false,
  hasActiveInvoice = false,
  hasAddons = false,
  serviceKey = null,
}) {
  if (!visit || !visit.id || !visit.customer_id) return [];
  const candidates = [];
  add(candidates, buildPropertyLinkCandidate({ visit, properties, hasSecondAddressHold }));
  add(candidates, buildFollowupZeroCandidate({ visit, serviceKey, hasActiveInvoice, hasAddons }));
  return attachTarget(candidates, {
    resource_type: 'scheduled_service',
    resource_id: visit.id,
    scope_type: 'customer',
    scope_id: visit.customer_id,
  });
}

function attachTarget(candidates, target) {
  return candidates.map((candidate) => ({ ...target, ...candidate }));
}

function add(candidates, candidate) {
  if (candidate) candidates.push(candidate);
}

module.exports = {
  RULE_VERSION,
  normalizeUsState,
  zipMatchesState,
  stateForZip,
  findExactPropertyMatch,
  normalizationCandidatesForCustomer,
  normalizationCandidatesForCustomerAccount,
  normalizationCandidatesForReminderContact,
  normalizationCandidatesForScheduledService,
  _private: {
    emailAutoApplyExclusions,
    nanpPhoneGuard,
    properCaseProposalGuard,
  },
};
