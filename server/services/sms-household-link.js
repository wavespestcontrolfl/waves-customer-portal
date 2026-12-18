'use strict';

// Household contact SMS linking & voice-isolation helpers (owner 2026-12-14).
// Part 1 (always on, $0): display-only household attribution for single-owner
// secondary_phone / non-agent service_contact*_phone contacts.
// Part 2 (GATE_SMS_HOUSEHOLD_AUTO_LINK='shadow'|'true', $0): deterministic 2-factor
// street-address + account-holder-name auto-link, voice-isolated, no-login, unconsented.

const { KNOWN_CALLER_PHONE_COLS, customerPhoneLookupKey } = require('../utils/known-caller-phone');
const { isStandaloneMessageRow, notStandaloneSmsSql } = require('../utils/call-link-override');
const { phoneIdentityKey, phoneMatchDigits, toE164 } = require('../utils/phone');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const { excludeRecruitingSmsLog } = require('../utils/recruiting-thread-scope');
const { SERVICE_CONTACT_SLOTS } = require('./customer-contact');
const { tenantPhoneKeys } = require('./call-visit-recipient');
const { whereLiveCustomer } = require('./customer-stages');
const { sameHouseNumberStreet } = require('./call-triage-flags');
const { splitStreetLineUnit, splitUnitFirstLine } = require('../utils/address-normalizer');
const { isSmsReaction } = require('./sms-intent');
const featureGates = require('../config/feature-gates');

const MAX_AUTO_LINKED_CONTACTS = 5;

const AGENT_SLOT_ROLES = new Set([
  'real_estate_agent', 'realtor', 'property_manager', 'builder', 'contractor', 'lender', 'title_agent',
]);
const COMMON_WORDS = new Set((
  'hi hey hello good morning afternoon evening thanks thank you yes please need want call text home house pest lawn ' +
  'spray waves road street lane drive court circle way ave blvd loop place trail terrace north south east west ' +
  'will may can could would should just are was were been have has had did does not but here there when what which ' +
  'who where why how hope faith grace joy april june august summer autumn winter spring day park dale glen hill ' +
  'lake brook chase grant price stone woods green brown white black gray grey king young long short rich best fine ' +
  'true free dear kind near soon late early last first only even still back down over also very much more some many ' +
  'each both same other new old real sure right left well great nice okay sorry help check look come going send sent ' +
  'get got let make take give tell ask know think see say said use work time week month year today tomorrow mark ' +
  'bill pat ray sue art don max ben dan sam tom rob bob ann lee gene dean drew wade reed cole page ward ford bell ' +
  'hall wood rose lily iris jade ruby ivy dawn star sky'
).split(' '));
const SUFFIX_VARIANTS = {
  st: 'st|street', rd: 'rd|road', ave: 'ave|avenue', blvd: 'blvd|boulevard', dr: 'dr|drive',
  ln: 'ln|lane', ct: 'ct|court', cir: 'cir|circle', way: 'way', loop: 'loop', pl: 'pl|place',
  trl: 'trl|trail', ter: 'ter|terr|terrace', pkwy: 'pkwy|parkway', hwy: 'hwy|highway',
  run: 'run', pass: 'pass', xing: 'xing|crossing', cv: 'cv|cove', vw: 'vw|view',
  walk: 'walk', path: 'path', bend: 'bend', trace: 'trace', sq: 'sq|square', pt: 'pt|point', row: 'row',
  est: 'est|ests|estate|estates', gdn: 'gdn|gdns|garden|gardens', mnr: 'mnr|manor',
  rdg: 'rdg|ridge', crk: 'crk|creek', mdw: 'mdw|mdws|meadow|meadows', hts: 'hts|heights',
  lndg: 'lndg|landing', vlg: 'vlg|village', plz: 'plz|plaza', cmn: 'cmn|cmns|common|commons',
};
const STREET_SUFFIX_CANON = Object.fromEntries(
  Object.entries(SUFFIX_VARIANTS).flatMap(([canon, pat]) => pat.split('|').map((v) => [v, canon])),
);
const COMPASS_CANON = {
  n: 'n', north: 'n', s: 's', south: 's', e: 'e', east: 'e', w: 'w', west: 'w',
  ne: 'ne', northeast: 'ne', nw: 'nw', northwest: 'nw', se: 'se', southeast: 'se', sw: 'sw', southwest: 'sw',
};
const ADDRESS_STOP_WORDS = new Set((
  'for at in on is and or please pls we need want to my our the with about from this that today tomorrow next call ' +
  'text spray treat service visit bug bugs ant ants pest lawn yard apt apartment unit ste suite lot spc space bldg ' +
  'building floor fl florida thanks thank hello hi hey ok okay yes no gate code pin'
).split(' '));
const COUNT_UNITS = new Set((
  'am pm min mins minute minutes hr hrs hour hours day days wk wks week weeks mo mos month months yr yrs year years ' +
  'dog dogs cat cats pet pets kid kids child children room rooms bed beds bath baths car cars time times bug bugs ' +
  'ant ants roach roaches spider spiders wasp wasps bee bees mouse mice rat rats tree trees bush bushes dollar ' +
  'dollars buck bucks cent cents percent pct sqft sq ft inch inches foot feet yard yards mile miles'
).split(' '));
const THIRD_PARTY_ROLE_RE = /\b(?:realtor|real\s+estate|agent|broker|property\s+manag(?:er|ement)|manag(?:e|es|ing)\s+(?:the\s+|this\s+|their\s+)?propert(?:y|ies)|i\s+manage\b|manag(?:e|es|ing)\s+\d|landlord|tenant|rent(?:er|ing|s)?|lease|leasing|hoa|contractor|builder|inspector|lender|title\s+(?:company|agent)|cleaner|cleaning|housekeeper|pool\s+(?:guy|tech|service|company)|lawn\s+(?:guy|crew|service)|landscape(?:r|ing)?|neighbor|neighbour|babysitter|nanny|caretaker|plumber|electrician|roofer|handyman|i(?:'m|\s+am)\s+not\b|this\s+(?:is\s+not|isn'?t)\b|that(?:'s|\s+is)\s+not\b|that\s+isn'?t\b|not\s+(?:the\s+)?(?:owner|account\s+holder|homeowner)|wrong\s+(?:number|person)|don'?t\s+(?:know|live)|no\s+longer\s+(?:live|at)\b|never\s+lived\b|moved\s+out|no\s+one\s+(?:here\s+)?(?:named|by\s+the\s+name))\b/i;
const UNIT_CUE_ALL_RE = /\b(?:apt|apartment|unit|ste|suite|lot|spc|space|bldg|building|floor)(?:\b|(?=\d|[a-rt-z](?:\b|\d)))/gi;
const DWELLING_UNIT_RE = /\b(?:apt|apartment|unit|ste|suite|lot|spc|space)(?:[\s.:/#-]+(?:no\.?\s*|number\s*)?([a-z0-9-]+)|(\d[a-z0-9-]*|[a-rt-z]\d[a-z0-9-]*|[a-rt-z]))\b|#\s*([a-z0-9-]+)\b/gi;
const BLDG_UNIT_RE = /\b(?:bldg|building)(?:[\s.:/#-]+(?:no\.?\s*|number\s*)?([a-z0-9-]+)|(\d[a-z0-9-]*|[a-rt-z]\d[a-z0-9-]*|[a-rt-z]))\b/gi;
const FLOOR_UNIT_RE = /\bfloor(?:[\s.:/#-]+(?:no\.?\s*|number\s*)?([a-z0-9-]+)|(\d[a-z0-9-]*))\b/gi;
const STREET_EXT_WORDS = new Set('estates estate gardens garden manor ridge creek meadows heights landing pointe commons plaza village hills oaks'.split(' '));
const SERVICE_NOUNS_AFTER = 'ant|ants|bug|bugs|bee|bees|wasp|wasps|roach|roaches|spider|spiders|termite|termites|pest|pests|weed|weeds|lawn|yard|pool|roof|gate|fence|door|tree|palm|grass|turf|mold|mildew|control|treatment|service|spray|damage|problem|issue|removal|inspection';
const ABBREV_DOT_RE = /\b(st|rd|ave|blvd|dr|ln|ct|cir|pl|trl|ter|terr|pkwy|hwy|n|s|e|w|ne|nw|se|sw|apt|ste|bldg|mr|mrs|ms)\.(?=\s|$)/gi;
const COMMA_DIR_RE = /\b(st|street|rd|road|ave|avenue|blvd|boulevard|dr|drive|ln|lane|ct|court|cir|circle|way|loop|pl|place|trl|trail|ter|terrace|pkwy|parkway|hwy|highway)\s*,\s*(n|s|e|w|ne|nw|se|sw|north|south|east|west|northeast|northwest|southeast|southwest)\b/gi;
const CUSTOMER_LINK_COLS = [
  'id', 'first_name', 'last_name', 'phone', 'secondary_phone', 'secondary_contact_name',
  'service_contact_name', 'service_contact_phone', 'service_contact_email', 'service_contact_role',
  'service_contact2_name', 'service_contact2_phone', 'service_contact2_email', 'service_contact2_role',
  'service_contact3_name', 'service_contact3_phone', 'service_contact3_email', 'service_contact3_role',
  'service_contacts_consent_at', 'service_preferences', 'address_line1', 'address_line2', 'city', 'zip',
];
const MAX_ADDRESS_CANDIDATE_ROWS = 100;

function parsePrefs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
}
const fullNameOf = (row) => [row?.first_name, row?.last_name].map((s) => String(s || '').trim()).filter(Boolean).join(' ');
const normWord = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

function isConfirmedOfficeSlot(prefs, key) {
  const list = Array.isArray(prefs.office_confirmed_slot_phones) ? prefs.office_confirmed_slot_phones : [];
  return list.some((e) => e && phoneIdentityKey(e.phone_key) === key && Boolean(e.by && e.at));
}
function isAutoLinkedSmsSlot(prefs, key) {
  const list = Array.isArray(prefs.auto_linked_sms_slot_phones) ? prefs.auto_linked_sms_slot_phones : [];
  return list.some((e) => e && phoneIdentityKey(e.phone_key) === key);
}
function autoLinkedContactsOf(prefs) {
  return (Array.isArray(prefs?.auto_linked_sms_contacts) ? prefs.auto_linked_sms_contacts : [])
    .filter((e) => e && phoneIdentityKey(e.phone_key || e.phone));
}

// Shared eligibility guard: if ANY service-contact slot on `row` holding `key`
// carries an agent role (realtor / PM / lender), reject `key` even if also in
// `secondary_phone` or another slot so history and attribution always agree.
function hasAgentSlotForKey(row, key) {
  for (const slot of SERVICE_CONTACT_SLOTS) {
    if (phoneIdentityKey(row[slot.phone]) !== key) continue;
    const role = String(row[slot.roleCol] || '').trim().toLowerCase();
    if (role && AGENT_SLOT_ROLES.has(role)) return true;
  }
  return false;
}

const trimOrNull = (v) => String(v || '').trim() || null;

const SMS_AUTO_LINK_SOURCE = 'sms_auto_link';
const CALL_CRM_AUTO_LINK_SOURCE = 'call_crm_address_link';
const autoLinkLiveEnabled = () => {
  const s = [
    ...(featureGates.smsHouseholdAutoLinkLive?.() === true ? [SMS_AUTO_LINK_SOURCE] : []),
    ...(featureGates.callCrmAddressLinkLive?.() === true ? [CALL_CRM_AUTO_LINK_SOURCE] : []),
  ];
  return s.length ? s : false;
};
const visibleAutoLinkedContactsOf = (prefs, includeAutoLinked = autoLinkLiveEnabled()) => {
  if (!includeAutoLinked) return [];
  const all = autoLinkedContactsOf(prefs);
  if (includeAutoLinked === true) return all;
  const allowed = Array.isArray(includeAutoLinked) ? includeAutoLinked : (autoLinkLiveEnabled() || []);
  return all.filter((e) => allowed.includes(e.source || SMS_AUTO_LINK_SOURCE));
};
const AUTO_LINK_PHONE_SQL = "EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(service_preferences->'auto_linked_sms_contacts') = 'array' THEN service_preferences->'auto_linked_sms_contacts' ELSE '[]'::jsonb END) elem WHERE regexp_replace(COALESCE(elem->>'phone_key', elem->>'phone', ''), '[^0-9]', '', 'g') = ANY(?::text[]))";
function matchedExtraContactOnRow(row, key, includeAutoLinked = autoLinkLiveEnabled()) {
  if (!key || phoneIdentityKey(row.phone) === key || hasAgentSlotForKey(row, key)) return null;
  const prefs = parsePrefs(row.service_preferences);
  const slotIdx = SERVICE_CONTACT_SLOTS.findIndex((s) => phoneIdentityKey(row[s.phone]) === key);
  if (slotIdx >= 0) {
    const slot = SERVICE_CONTACT_SLOTS[slotIdx];
    return { slotKind: slot.role, slotIndex: slotIdx, contactName: trimOrNull(row[slot.name]), slotRole: trimOrNull(row[slot.roleCol])?.toLowerCase() || null, autoLinked: isAutoLinkedSmsSlot(prefs, key) && !isConfirmedOfficeSlot(prefs, key) };
  }
  if (phoneIdentityKey(row.secondary_phone) === key) {
    return { slotKind: 'secondary_phone', slotIndex: -1, contactName: trimOrNull(row.secondary_contact_name), slotRole: 'secondary', autoLinked: false };
  }
  if (!includeAutoLinked) return null;
  const autoEntry = visibleAutoLinkedContactsOf(prefs, includeAutoLinked).find((e) => phoneIdentityKey(e.phone_key || e.phone) === key);
  return autoEntry ? { slotKind: 'auto_linked_sms', slotIndex: -1, contactName: trimOrNull(autoEntry.name), slotRole: trimOrNull(autoEntry.role)?.toLowerCase() || 'family_member', autoLinked: true } : null;
}
function formatHouseholdDisplayLabel(contactName, holderName) {
  const holder = String(holderName || '').trim();
  const contact = String(contactName || '').trim();
  if (!holder) return contact || null;
  return !contact || normWord(contact) === normWord(holder) ? `${holder} (Household)` : `${contact} (${holder})`;
}
async function queryCustomersByAllPhoneDigits(dbLike, digitVariants, limit = null, { includeAutoLinked = autoLinkLiveEnabled() } = {}) {
  const variants = [...new Set((digitVariants || []).filter(Boolean))];
  if (!variants.length) return [];
  const colFrag = KNOWN_CALLER_PHONE_COLS.map((c) => `regexp_replace(COALESCE(${c}, ''), '[^0-9]', '', 'g') = ANY(?::text[])`).join(' OR ');
  const sql = includeAutoLinked ? `(${colFrag} OR ${AUTO_LINK_PHONE_SQL})` : `(${colFrag})`;
  const bindings = includeAutoLinked ? [...KNOWN_CALLER_PHONE_COLS.map(() => variants), variants] : KNOWN_CALLER_PHONE_COLS.map(() => variants);
  let q = dbLike('customers').select(CUSTOMER_LINK_COLS).whereNull('deleted_at').whereRaw(sql, bindings);
  if (limit) q = q.limit(limit);
  return q;
}
function indexOwnersByPhoneKey(rows, wantedKeys, includeAutoLinked = autoLinkLiveEnabled()) {
  const ownersByKey = new Map();
  for (const row of rows || []) {
    const autoKeys = includeAutoLinked ? visibleAutoLinkedContactsOf(parsePrefs(row.service_preferences), includeAutoLinked).map((e) => phoneIdentityKey(e.phone_key || e.phone)) : [];
    const rowKeys = new Set([...KNOWN_CALLER_PHONE_COLS.map((c) => phoneIdentityKey(row[c])), ...autoKeys].filter(Boolean));
    for (const key of rowKeys) {
      if (!wantedKeys.has(key)) continue;
      if (!ownersByKey.has(key)) ownersByKey.set(key, []);
      ownersByKey.get(key).push(row);
    }
  }
  return ownersByKey;
}

function buildHouseholdContactResult(row, key, includeAutoLinked = autoLinkLiveEnabled()) {
  const match = matchedExtraContactOnRow(row, key, includeAutoLinked);
  if (!match) return null;
  const holderName = fullNameOf(row);
  return {
    customer: row, customerId: row.id, customerName: holderName,
    contactName: match.contactName, slotKind: match.slotKind, slotIndex: match.slotIndex,
    slotRole: match.slotRole, autoLinked: match.autoLinked,
    displayLabel: formatHouseholdDisplayLabel(match.contactName, holderName),
  };
}

// Batched single-query household resolver for an entire inbox page (prevents N+1).
// Returns Map<phoneIdentityKey, householdResult> for keys owned by EXACTLY ONE live
// customer via secondary_phone or a non-agent service_contact*_phone slot.
async function resolveSavedHouseholdSmsContactsBatch(dbLike, phones) {
  const wantedKeys = new Set();
  const allDigits = [];
  for (const raw of phones || []) {
    const key = phoneIdentityKey(raw);
    const variants = key ? phoneMatchDigits(raw) : [];
    if (!key || !variants.length) continue;
    if (!wantedKeys.has(key)) {
      wantedKeys.add(key);
      allDigits.push(...variants);
    }
  }
  if (!wantedKeys.size || !allDigits.length) return new Map();
  const includeAutoLinked = autoLinkLiveEnabled();
  const rows = await queryCustomersByAllPhoneDigits(dbLike, allDigits, null, { includeAutoLinked });
  const ownersByKey = indexOwnersByPhoneKey(rows, wantedKeys, includeAutoLinked);
  const out = new Map();
  for (const [key, owners] of ownersByKey.entries()) {
    if (owners.length !== 1) continue;
    const hit = buildHouseholdContactResult(owners[0], key, includeAutoLinked);
    if (hit) out.set(key, hit);
  }
  return out;
}

async function resolveSavedHouseholdSmsContact(dbLike, phone) {
  const key = phoneIdentityKey(phone);
  if (!key) return null;
  const batch = await resolveSavedHouseholdSmsContactsBatch(dbLike, [phone]);
  return batch.get(key) || null;
}

async function listUniqueHouseholdPhonesForCustomer(dbLike, customerId) {
  const row = await dbLike('customers').where({ id: customerId }).whereNull('deleted_at').first(CUSTOMER_LINK_COLS);
  if (!row) return [];
  const candidatePhones = [];
  const seen = new Set();
  const includeAutoLinked = autoLinkLiveEnabled();
  const autoPhones = includeAutoLinked
    ? visibleAutoLinkedContactsOf(parsePrefs(row.service_preferences), includeAutoLinked).map((e) => e.phone).filter(Boolean)
    : [];
  const rawPhones = [row.secondary_phone, ...SERVICE_CONTACT_SLOTS.map((s) => row[s.phone]), ...autoPhones].filter(Boolean);
  for (const phone of rawPhones) {
    const key = phoneIdentityKey(phone);
    if (!key || seen.has(key) || !matchedExtraContactOnRow(row, key, includeAutoLinked)) continue;
    seen.add(key);
    candidatePhones.push({ phone, key });
  }
  if (!candidatePhones.length) return [];
  const batch = await resolveSavedHouseholdSmsContactsBatch(dbLike, candidatePhones.map((c) => c.phone));
  return candidatePhones
    .filter(({ key }) => String(batch.get(key)?.customerId || '') === String(customerId))
    .map(({ phone }) => phone);
}

function householdClientSummary(hh) {
  if (!hh) return null;
  return {
    customerId: hh.customerId, customerName: hh.customerName, contactName: hh.contactName,
    slotKind: hh.slotKind, slotRole: hh.slotRole, autoLinked: Boolean(hh.autoLinked),
  };
}

function matchedHouseholdForMessage(m, fallbackEntry) {
  const rawHh = fallbackEntry?._householdContact || null;
  if (!rawHh) return null;
  return !m.customer_id || String(rawHh.customerId) === String(m.customer_id) ? rawHh : null;
}

function resolveRecipientCustomerId(m, contactKey, hh, fallbackCustomer) {
  if (!m.customer_id) return hh ? null : (fallbackCustomer?.id || null);
  const currentKey = phoneIdentityKey(m.customer_phone);
  return contactKey && currentKey && contactKey === currentKey ? m.customer_id : null;
}

function resolveMessageHouseholdIdentity(m, fallbackCustomers, customerDisplayName) {
  const initialContact = m.effective_contact_phone || m.contact_phone || m.customer_phone;
  const fallbackEntry = !isStandaloneMessageRow(m) && initialContact ? fallbackCustomers.get(phoneIdentityKey(initialContact)) : null;
  const fallbackCustomer = m.customer_id ? null : fallbackEntry;
  const hh = matchedHouseholdForMessage(m, fallbackEntry);
  const contact = initialContact || fallbackCustomer?.phone;
  const contactKey = phoneIdentityKey(contact);
  const baseName = m.first_name ? `${m.first_name} ${m.last_name || ''}`.trim() : customerDisplayName(fallbackCustomer);
  return {
    fallbackCustomer, contact, contactKey,
    customerName: hh ? hh.displayLabel : baseName,
    recipientCustomerId: resolveRecipientCustomerId(m, contactKey, hh, fallbackCustomer),
    householdContact: householdClientSummary(hh),
  };
}

async function hasLiveLeadForPhone(dbLike, rawPhone) {
  const variants = phoneMatchDigits(rawPhone);
  if (!variants.length) return false;
  return Boolean(await dbLike('leads').whereNull('deleted_at')
    .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ANY(?::text[])", [variants]).first('id'));
}
function canonicalStreetSuffix(line) {
  const words = String(line || '').trim().split(/\s+/).map(normWord).filter(Boolean);
  for (let i = words.length - 1; i >= 1; i -= 1) if (STREET_SUFFIX_CANON[words[i]]) return STREET_SUFFIX_CANON[words[i]];
  return null;
}
function isNonStreetPhrase(kept, suffix) {
  const street = kept.join(' ');
  if (street.length < 3 || !/[A-Za-z]{2,}/.test(street)) return true;
  return !suffix && (kept.some((w) => COUNT_UNITS.has(normWord(w))) || kept.every((w) => w === w.toLowerCase() && COMMON_WORDS.has(normWord(w))));
}
function isTrailingStreetExt(token) {
  const w = normWord(token);
  return Boolean(w && !COMMON_WORDS.has(w) && (STREET_EXT_WORDS.has(w) || /^[A-Z]/.test(token)));
}
const isStateOrZipToken = (w) => /^(?:fl|florida|\d{5})$/.test(normWord(w));
function trimAtStreetSuffix(tokens, stopAfter) {
  let lastSuffixIdx = -1;
  for (let i = 1; i < tokens.length; i += 1) if (STREET_SUFFIX_CANON[normWord(tokens[i])]) lastSuffixIdx = i;
  if (lastSuffixIdx < 1) return { kept: tokens, suffix: null };
  const suffix = STREET_SUFFIX_CANON[normWord(tokens[lastSuffixIdx])];
  const after = tokens[lastSuffixIdx + 1];
  if (after && COMPASS_CANON[normWord(after)]) return { kept: tokens.slice(0, lastSuffixIdx + 2), suffix };
  if (after && !isStateOrZipToken(stopAfter) && isTrailingStreetExt(after)) return { kept: tokens, suffix: null };
  return { kept: tokens.slice(0, lastSuffixIdx + 1), suffix };
}
function completeStreetPhrase(house, rawTail) {
  const allWords = rawTail.trim().split(/\s+/).filter(Boolean);
  const tokens = [];
  for (const raw of allWords) {
    const tok = normWord(raw);
    if (!tok || ADDRESS_STOP_WORDS.has(tok) || (tokens.length >= 1 && /^\d+$/.test(tok))) break;
    tokens.push(raw.replace(/\.$/, ''));
  }
  const { kept, suffix } = trimAtStreetSuffix(tokens, allWords[tokens.length]);
  return isNonStreetPhrase(kept, suffix) ? null : { house, line: `${house} ${kept.join(' ')}`, suffix };
}
function extractStreetCandidates(text) {
  const out = [];
  const seen = new Set();
  const norm = String(text || '').replace(ABBREV_DOT_RE, '$1').replace(COMMA_DIR_RE, '$1 $2');
  const re = /\b(\d{1,6}[A-Za-z]?)\s+([A-Za-z0-9][A-Za-z0-9'.-]*(?:\s+[A-Za-z0-9][A-Za-z0-9'.-]*){0,5})/g;
  for (const clause of norm.split(/[\r\n,;!?)()]+|\.(?:\s+|$)/)) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(clause)) !== null && out.length < 20) {
      re.lastIndex = m.index + m[1].length + 1;
      if (m.index > 0 && /[-/]/.test(clause[m.index - 1])) continue;
      const candidate = completeStreetPhrase(m[1], m[2]);
      const key = candidate?.line.toLowerCase();
      if (!candidate || seen.has(key)) continue;
      seen.add(key);
      out.push(candidate);
    }
  }
  return out;
}
const escapeRegExp = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function addressSpanRegex(span) {
  const rawTokens = String(span || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim().split(/\s+/).filter(Boolean);
  if (!rawTokens.length) return null;
  const parts = rawTokens.map((tok, idx) => {
    const canon = idx > 0 ? STREET_SUFFIX_CANON[normWord(tok)] : null;
    return canon && SUFFIX_VARIANTS[canon] ? `(?:${SUFFIX_VARIANTS[canon]})\\.?` : `${escapeRegExp(tok.replace(/\.$/, ''))}\\.?`;
  });
  return new RegExp(`\\b${parts.join('[\\s,.-]+')}\\b`, 'gi');
}
const normAscii = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[\u2018\u2019]/g, "'");
const namePattern = (name) => normAscii(name).trim().split(/['\s-]+/).filter(Boolean).map(escapeRegExp).join("['\\s-]*");
function stripAddressFromText(text, matchedLine, customer) {
  let cleaned = normAscii(text).replace(/\s+/g, ' ');
  for (const span of [matchedLine, customer?.address_line1, customer?.city]) {
    const re = addressSpanRegex(span);
    if (re && String(span || '').trim().length >= 3) cleaned = cleaned.replace(re, ' ');
  }
  return cleaned;
}
const textContainsWord = (haystack, word) => {
  const pat = normWord(word).length >= 2 ? namePattern(word) : '';
  return Boolean(pat && new RegExp(`(?<![a-z0-9])${pat}(?![a-z0-9])`, 'i').test(normAscii(haystack)));
};
function explicitHolderNameReference(haystack, name) {
  const esc = namePattern(name);
  if (!esc || new RegExp(`(?<![a-z0-9])${esc}\\s+(?:${SERVICE_NOUNS_AFTER})\\b`, 'i').test(haystack)) return false;
  const cueBefore = new RegExp(`\\b(?:(?:account|listed|billed|registered|name)(?:\\s+is)?\\s+under|under\\s+(?:the\\s+name|account)|account|husband|wife|spouse|partner|fiance|fiancee|mom|mother|dad|father|son|daughter|mr|mrs|ms|miss|dr|(?:calling|texting|messaging|reaching\\s+out|writing|checking\\s+in)\\s+for|for\\s+(?:my|our)\\s+(?:husband|wife|spouse|partner|fiance|fiancee|mom|mother|dad|father|son|daughter))\\.?\\s+${esc}(?![a-z0-9])`, 'i');
  const suffixCue = new RegExp(`(?<![a-z0-9])${esc}\\s+(?:family|household|residence|account)\\b`, 'i');
  const possessive = new RegExp(`(?<!\\b(?:the|a|an|my|our|your|this|that)\\s+)(?<![a-z0-9])${esc}'s\\b`, 'i');
  return cueBefore.test(haystack) || suffixCue.test(haystack) || possessive.test(haystack);
}
const adjacentFullName = (haystack, first, last) => {
  const [f, l] = [namePattern(first), namePattern(last)];
  return Boolean(f && l && new RegExp(`(?<![a-z0-9])${f}[\\s.]+${l}(?![a-z0-9])|(?<![a-z0-9])${l},\\s*${f}(?![a-z0-9])`, 'i').test(haystack));
};
function senderSharesSurname(haystack, last) {
  const sender = extractSenderName(haystack, null);
  const parts = sender ? sender.split(/\s+/).filter(Boolean) : [];
  return parts.length >= 2 && normWord(parts[parts.length - 1]) === normWord(last);
}
function nameTokenState(haystack, rawName, minLen) {
  const name = String(rawName || '').trim();
  const present = name.length >= 2 && textContainsWord(haystack, name);
  const safe = present && !COMMON_WORDS.has(normWord(name));
  return { name, present, safe, safeLong: safe && name.length >= minLen, cue: present && explicitHolderNameReference(haystack, name) };
}
function holderNameAgreement(text, customer, matchedLine) {
  const nonAddressText = stripAddressFromText(text, matchedLine, customer);
  const first = nameTokenState(nonAddressText, customer.first_name, 3);
  const last = nameTokenState(nonAddressText, customer.last_name, 4);
  if (first.present && last.present && (first.safe || last.safe)
    && (first.cue || last.cue || adjacentFullName(nonAddressText, first.name, last.name))) {
    return 'full_name_and_address';
  }
  if (last.safeLong && (last.cue || senderSharesSurname(nonAddressText, last.name))) return 'last_name_and_address';
  return first.safeLong && first.cue ? 'first_name_and_address' : null;
}
function extractSenderName(text, holder) {
  const raw = String(text || '');
  const holderNorm = normWord(fullNameOf(holder));
  for (const re of [
    /\b(?:[Tt]his is|[Ii]'?m|[Mm]y name is)\s+([A-Z][a-z]{1,18}(?:\s+[A-Z][a-z]{1,18})?)/,
    /\b(?:[Hh]i|[Hh]ey|[Hh]ello)\s+[A-Za-z]+[!,.]?\s+([A-Z][a-z]{1,18}\s+[A-Z][a-z]{1,18})\s*\(/,
  ]) {
    const m = raw.match(re);
    const name = m?.[1]?.trim();
    const firstTok = name ? normWord(name.split(/\s+/)[0]) : '';
    if (!firstTok || COMMON_WORDS.has(firstTok) || (holderNorm && normWord(name) === holderNorm)) continue;
    return name;
  }
  return null;
}
function collectUnitMatches(re, text) {
  const out = new Set();
  let keywordCount = 0;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const tok = normWord(m[1] || m[2] || m[3]);
    if (tok) out.add(tok);
    if (!m[3]) keywordCount += 1;
  }
  return { values: [...out], keywordCount };
}
function parseTypedUnits(text) {
  const raw = String(text || '');
  const dwelling = collectUnitMatches(DWELLING_UNIT_RE, raw);
  const bldg = collectUnitMatches(BLDG_UNIT_RE, raw);
  const floor = collectUnitMatches(FLOOR_UNIT_RE, raw);
  const cueCount = (raw.match(UNIT_CUE_ALL_RE) || []).length;
  const parsedKeywords = dwelling.keywordCount + bldg.keywordCount + floor.keywordCount;
  return { dwelling: dwelling.values, bldg: bldg.values, floor: floor.values, hasUnresolved: parsedKeywords < cueCount };
}
const unitSetMismatch = (stated, onFile) => stated.length > 0 && (!onFile.length || stated.some((u) => !onFile.includes(u)));
function unitConflictBetween(text, customer) {
  const stated = parseTypedUnits(text);
  if (stated.hasUnresolved) return true;
  if (!stated.dwelling.length && !stated.bldg.length && !stated.floor.length) return false;
  const onFileLine = `${customer.address_line1 || ''} ${customer.address_line2 || ''}`.trim();
  const file = parseTypedUnits(onFileLine);
  const rawLine2 = String(customer.address_line2 || '').trim();
  if (!file.dwelling.length && rawLine2 && !UNIT_CUE_ALL_RE.test(rawLine2)) {
    const bare = normWord(rawLine2);
    if (bare) file.dwelling.push(bare);
  }
  UNIT_CUE_ALL_RE.lastIndex = 0;
  return unitSetMismatch(stated.dwelling, file.dwelling)
    || unitSetMismatch(stated.bldg, file.bldg)
    || unitSetMismatch(stated.floor, file.floor);
}
function streetDirectional(line) {
  const norm = String(line || '').replace(ABBREV_DOT_RE, '$1');
  const rest = (splitUnitFirstLine(norm) || {}).rest || norm;
  const peeled = splitStreetLineUnit(rest).street || rest;
  const words = peeled.trim().split(/\s+/).slice(1).map(normWord).filter(Boolean);
  if (words.length < 2) return '';
  const pre = COMPASS_CANON[words[0]] || '';
  const post = COMPASS_CANON[words[words.length - 1]] || '';
  return pre || post ? `${pre}:${post}` : '';
}
function zipConflictBetween(text, customer, matchedHouse = '') {
  const onFileZip = String(customer.zip || '').replace(/\D/g, '').slice(0, 5);
  if (onFileZip.length !== 5) return false;
  const houseDigits = String(matchedHouse || '').replace(/\D/g, '');
  const scrubbed = String(text || '').replace(/\b(?:EST|INV|JOB)-\d{4}-\d+\b/gi, ' ')
    .replace(/(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g, ' ');
  return [...scrubbed.matchAll(/\b(\d{5})(?:-\d{4})?\b/g)].map((m) => m[1]).filter((z) => z !== houseDigits).some((z) => z !== onFileZip);
}
function hasConflictingStreetCandidates(candidates) {
  return candidates.length > 1 && candidates.slice(1).some((c) => !sameHouseNumberStreet(candidates[0].line, c.line));
}
function stripRowCityTail(candidate, rowCity) {
  const city = String(rowCity || '').trim();
  if (!city || candidate.suffix) return candidate;
  const re = new RegExp(`\\s+${escapeRegExp(city)}$`, 'i');
  if (!re.test(candidate.line)) return candidate;
  const trimmed = candidate.line.replace(re, '').trim();
  const suffix = canonicalStreetSuffix(trimmed);
  return suffix ? { ...candidate, line: trimmed, suffix } : candidate;
}
const currentBodySupportsCustomer = (body, customer, matchedLine) => (
  extractStreetCandidates(body).some((c) => streetCandidateMatchesRow(c, customer.address_line1, customer.city))
  || Boolean(holderNameAgreement(body, customer, matchedLine))
);
function streetCandidateMatchesRow(candidate, rowAddress, rowCity = '') {
  const eff = stripRowCityTail(candidate, rowCity);
  if (!rowAddress || !sameHouseNumberStreet(eff.line, rowAddress)) return false;
  if (streetDirectional(eff.line) !== streetDirectional(rowAddress)) return false;
  const rowSuffix = canonicalStreetSuffix(rowAddress);
  return !(eff.suffix && rowSuffix && eff.suffix !== rowSuffix);
}
function findUniqueAddressMatch(activeRows, candidates, combined) {
  const matched = [];
  for (const row of activeRows) {
    if (!candidates.every((c) => streetCandidateMatchesRow(c, row.address_line1, row.city))) continue;
    const hit = stripRowCityTail(candidates[0], row.city);
    if (unitConflictBetween(combined, row) || zipConflictBetween(combined, row, hit.house)) continue;
    matched.push({ row, matchedLine: hit.line });
  }
  return matched.length === 1 ? matched[0] : null;
}

const hasAutoLinkCapacity = (customer) => autoLinkedContactsOf(parsePrefs(customer?.service_preferences)).length < MAX_AUTO_LINKED_CONTACTS;

function usAutoLinkE164(phone) {
  const e164 = toE164(phone);
  return e164 && e164.startsWith('+1') && customerPhoneLookupKey(e164).length === 10 ? e164 : null;
}

async function matchHouseholdAccountFromSmsText(dbLike, { phone, body, recentBodies = [] }) {
  const e164 = usAutoLinkE164(phone);
  if (!e164) return null;
  if ((await queryCustomersByAllPhoneDigits(dbLike, phoneMatchDigits(e164), 1, { includeAutoLinked: true })).length > 0) return null;
  if (await hasLiveLeadForPhone(dbLike, e164)) return null;
  const cleanRecent = recentBodies.filter((b) => b && !isSmsReaction(b)).slice(0, 5);
  const combined = normAscii([body, ...cleanRecent].filter(Boolean).join(' \n '));
  if (THIRD_PARTY_ROLE_RE.test(combined)) return null;
  const candidates = extractStreetCandidates(combined);
  if (!candidates.length || hasConflictingStreetCandidates(candidates)) return null;
  const patterns = [...new Set(candidates.map((c) => c.house.toLowerCase()))].slice(0, 6).map((h) => `(^|[^a-z0-9])${h} `);
  const matchSql = patterns.map(() => "LOWER(COALESCE(address_line1, '')) ~ ?").join(' OR ');
  const activeRows = await whereLiveCustomer(dbLike('customers').select(CUSTOMER_LINK_COLS))
    .whereRaw(`(${matchSql})`, patterns).orderBy('id', 'asc').limit(MAX_ADDRESS_CANDIDATE_ROWS + 1);
  if (activeRows.length > MAX_ADDRESS_CANDIDATE_ROWS) return null;
  const uniqueHit = findUniqueAddressMatch(activeRows, candidates, combined);
  if (!uniqueHit) return null;
  const { row: customer, matchedLine } = uniqueHit;
  const nameBasis = holderNameAgreement(combined, customer, matchedLine);
  const strongMatch = Boolean(nameBasis && currentBodySupportsCustomer(body, customer, matchedLine));
  return {
    customer, customerId: customer.id, customerName: fullNameOf(customer),
    address: [customer.address_line1, customer.city, customer.zip].filter(Boolean).join(', '),
    matchedLine, strongMatch, matchBasis: strongMatch ? nameBasis : 'address_only',
    extractedContactName: extractSenderName(combined, customer),
    hasFreeSlot: hasAutoLinkCapacity(customer),
  };
}

function buildAutoLinkPrefs(rawPrefs, { e164, key, contactName, matchBasis, smsSid }) {
  const prefs = { ...parsePrefs(rawPrefs) };
  const list = autoLinkedContactsOf(prefs).filter((e) => phoneIdentityKey(e.phone_key || e.phone) !== key);
  list.push({
    phone: e164, phone_key: key, name: String(contactName || '').trim().slice(0, 100) || 'Household Contact',
    at: new Date().toISOString(), source: 'sms_auto_link', sms_sid: smsSid || null, match_basis: matchBasis || null,
  });
  prefs.auto_linked_sms_contacts = list;
  return prefs;
}
async function writeAutoLinkedContact(trx, cust, { e164, key, contactName, matchBasis, smsSid }) {
  const prefs = buildAutoLinkPrefs(cust.service_preferences, { e164, key, contactName, matchBasis, smsSid });
  await trx('customers').where({ id: cust.id }).update({ service_preferences: JSON.stringify(prefs), updated_at: trx.fn.now() });
  await trx('activity_log').insert({
    customer_id: cust.id, action: 'sms_household_auto_linked',
    description: `Auto-linked SMS household contact ***${key.slice(-4)} (unconfirmed, inbox-only)`,
    metadata: JSON.stringify({ phone_last4: key.slice(-4), match_basis: matchBasis || null, sms_sid: smsSid || null }),
  });
  return { outcome: 'auto_linked', customerId: cust.id };
}
async function logShadowAutoLink(conn, { customerId, key, matchBasis, smsSid, contactName }) {
  const cust = await whereLiveCustomer(conn('customers').where({ id: customerId })).first(CUSTOMER_LINK_COLS);
  if (!cust) return { outcome: 'not_found' };
  const hasFreeSlot = hasAutoLinkCapacity(cust);
  await conn('activity_log').insert({
    customer_id: customerId, action: 'sms_household_auto_link_shadow',
    description: `Shadow household SMS link match (${matchBasis}) for ***${key.slice(-4)}`,
    metadata: JSON.stringify({ phone_last4: key.slice(-4), match_basis: matchBasis || null, sms_sid: smsSid || null, has_free_slot: hasFreeSlot, has_extracted_name: Boolean(contactName) }),
  });
  return { outcome: 'shadow_logged', customerId, hasFreeSlot };
}

async function autoLinkSmsHouseholdContact(conn, { phone, customerId, contactName, matchBasis, smsSid, mode, body = null, recentBodies = [] }) {
  if (mode !== 'shadow' && mode !== 'true') return { outcome: 'gate_off' };
  const e164 = usAutoLinkE164(phone);
  if (!e164 || !customerId) return { outcome: 'invalid_input' };
  const key = customerPhoneLookupKey(e164);
  if (mode === 'shadow') return logShadowAutoLink(conn, { customerId, key, matchBasis, smsSid, contactName });
  return conn.transaction(async (trx) => {
    await lockSmsPhone(trx, e164);
    const cust = await whereLiveCustomer(trx('customers').where({ id: customerId })).forUpdate().first(CUSTOMER_LINK_COLS);
    if (!cust) return { outcome: 'not_found' };
    if ((await queryCustomersByAllPhoneDigits(trx, phoneMatchDigits(e164), 1, { includeAutoLinked: true })).length > 0) return { outcome: 'already_known' };
    if (await hasLiveLeadForPhone(trx, e164)) return { outcome: 'lead_exists' };
    if ((await tenantPhoneKeys(customerId, { conn: trx })).has(key)) return { outcome: 'tenant_phone' };
    if (body !== null) {
      const recheck = await matchHouseholdAccountFromSmsText(trx, { phone: e164, body, recentBodies });
      if (!recheck || !recheck.strongMatch || String(recheck.customerId) !== String(customerId)) return { outcome: 'revalidation_failed' };
    }
    if (!hasAutoLinkCapacity(cust)) {
      await trx('activity_log').insert({
        customer_id: customerId, action: 'sms_household_auto_link_slots_full',
        description: `Skipped SMS household auto-link for ***${key.slice(-4)}: max auto-linked contacts reached`,
        metadata: JSON.stringify({ phone_last4: key.slice(-4), sms_sid: smsSid || null }),
      });
      return { outcome: 'slots_full' };
    }
    return writeAutoLinkedContact(trx, cust, { e164, key, contactName, matchBasis, smsSid });
  });
}

async function loadRecentThreadBodies(conn, e164, toPhone, smsSid = null, { days = 7, limit = 5, requireToPhone = true } = {}) {
  const toVariants = toPhone ? phoneMatchDigits(toPhone) : [];
  if (requireToPhone && !toVariants.length) return [];
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  let q = excludeRecruitingSmsLog(conn('sms_log'), 'message_type').where({ direction: 'inbound' }).where('created_at', '>=', since)
    .whereRaw("NOT (COALESCE(metadata->'spam_verdict'->>'enforced', 'false') = 'true')")
    .whereRaw(notStandaloneSmsSql())
    .whereRaw("regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g') = ANY(?::text[])", [phoneMatchDigits(e164)]);
  if (toVariants.length) q = q.whereRaw("regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g') = ANY(?::text[])", [toVariants]);
  if (smsSid) q = q.where((qb) => qb.whereNull('twilio_sid').orWhereNot('twilio_sid', smsSid));
  const rows = await q.orderBy('created_at', 'desc').limit(limit).select('message_body');
  return rows.map((r) => r.message_body).filter((b) => b && !isSmsReaction(b));
}

async function resolveOrAutoLinkHouseholdForInbound(conn, { phone, toPhone, body, smsSid }) {
  const saved = await resolveSavedHouseholdSmsContact(conn, phone);
  if (saved) return saved;
  const mode = featureGates.smsHouseholdAutoLinkMode?.() || 'off';
  if (mode !== 'shadow' && mode !== 'true') return null;
  const e164 = usAutoLinkE164(phone);
  if (!e164 || !String(body || '').trim()) return null;
  const recentBodies = await loadRecentThreadBodies(conn, e164, toPhone, smsSid);
  const match = await matchHouseholdAccountFromSmsText(conn, { phone: e164, body, recentBodies });
  if (!match || !match.strongMatch) return null;
  const linked = await autoLinkSmsHouseholdContact(conn, {
    phone: e164, customerId: match.customerId, contactName: match.extractedContactName,
    matchBasis: match.matchBasis, smsSid, mode, body, recentBodies,
  });
  return linked?.outcome === 'auto_linked' ? resolveSavedHouseholdSmsContact(conn, e164) : null;
}

async function hasAutoLinkedSmsContact(conn, phone) {
  const sources = autoLinkLiveEnabled();
  if (!sources) return false;
  const key = phoneIdentityKey(phone);
  const variants = key ? phoneMatchDigits(phone) : [];
  if (!variants.length) return false;
  const rows = await conn('customers').whereNull('deleted_at').whereRaw(AUTO_LINK_PHONE_SQL, [variants]).select('id', 'service_preferences');
  return (rows || []).some((r) => visibleAutoLinkedContactsOf(parsePrefs(r.service_preferences), sources).some((e) => phoneIdentityKey(e.phone_key || e.phone) === key));
}

module.exports = {
  AGENT_SLOT_ROLES, MAX_ADDRESS_CANDIDATE_ROWS,
  resolveSavedHouseholdSmsContact, resolveSavedHouseholdSmsContactsBatch,
  listUniqueHouseholdPhonesForCustomer, resolveMessageHouseholdIdentity,
  matchHouseholdAccountFromSmsText, autoLinkSmsHouseholdContact,
  resolveOrAutoLinkHouseholdForInbound, hasAutoLinkedSmsContact,
  _shared: {
    CUSTOMER_LINK_COLS, parsePrefs, usAutoLinkE164, autoLinkedContactsOf,
    queryCustomersByAllPhoneDigits, loadRecentThreadBodies,
  },
  _private: {
    extractStreetCandidates, holderNameAgreement, extractSenderName,
    formatHouseholdDisplayLabel, isAutoLinkedSmsSlot, isConfirmedOfficeSlot,
    hasAgentSlotForKey, unitConflictBetween, zipConflictBetween,
  },
};
