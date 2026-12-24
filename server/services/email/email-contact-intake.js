const db = require('../../models/db');
const logger = require('../logger');
const TWILIO_NUMBERS = require('../../config/twilio-numbers');
const {
  parseRawAddress,
  normalizeStreetLine,
  splitStreetLineUnit,
  splitStreetLineUnitParts,
  premiseUnitKey,
} = require('../../utils/address-normalizer');
const {
  toE164,
  isLikelyE164,
  isImpossibleNanpPhone,
  phoneIdentityKey,
  phoneMatchDigits,
  nanpNationalDigits,
} = require('../../utils/phone');
const { domainFromAddress, normalizeAddress } = require('./spam-blocker');
const { heardAboutFillIfEmpty } = require('../heard-about');

// Labels that describe a phone type or conjunction rather than a person's name.
const GENERIC_PHONE_LABELS = new Set([
  'cell', 'mobile', 'home', 'work', 'office', 'main', 'fax',
  'primary', 'secondary', 'phone', 'tel', 'telephone', 'direct',
  'call', 'text', 'sms', 'day', 'evening', 'personal', 'business',
  'or', 'and', 'alt', 'alternate', 'backup', 'ext', 'extension',
  'preferred', 'best', 'number', 'num', 'no', 'voice', 'landline',
  'contact', 'callback', 'whatsapp',
]);

// Matches domestic (10-digit or leading 1 + 10-digit, with optional +country)
// or international (+country + 8..16 digits) phone numbers, bounded so longer
// order/account numbers never false-match.
const PHONE_MATCH_RE = /(?<!\d)(?:(?:\+\d{1,3}|1)[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)(?:\s*(?:ext\.?|extension|x)\s*\d{1,6}(?!\d))?|(?<!\d)\+\d[\d\s().-]{7,16}\d(?!\d)/gi;
const EXT_TAIL_RE = /\s*(?:ext\.?|extension|x)\s*\d{1,6}\s*$/i;
const TRAILING_PAREN_RE = /\s*\(([^()]{1,120})\)\s*$/;
const INLINE_PAREN_RE = /\s*\([^()]{1,40}\)\s*/g;
const TRAILING_COUNTRY_RE = /,?\s*(?:USA|United States(?: of America)?)\s*$/i;
const CITY_ONLY_TAIL_RE = /^(?:FL(?:ORIDA)?(?:\s+\d{5}(?:-\d{4})?)?|\d{5}(?:-\d{4})?)$/i;
const COMMA_FREE_STATE_ZIP_RE = /\b(?:FL(?:ORIDA)?|\d{5}(?:-\d{4})?)\s*$/i;
const LEADING_DIRECTIONAL_RE = /^(N|S|E|W|NE|NW|SE|SW)\s+(.+)$/i;
const BARE_DIRECTIONAL_RE = /^(?:N|S|E|W|NE|NW|SE|SW)$/i;

const CUSTOMER_PHONE_COLS = [
  'phone',
  'secondary_phone',
  'service_contact_phone',
  'service_contact2_phone',
  'service_contact3_phone',
];

function defaultIsOwnNumber(phone) {
  if (!phone) return false;
  try {
    return !!TWILIO_NUMBERS.findByNumber(phone);
  } catch {
    return false;
  }
}

function cleanContactLabel(raw) {
  const text = String(raw || '')
    .replace(/^[\s:;,\-–—/()]+|[\s:;,\-–—/()]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length < 2 || text.length > 80) return null;
  if (/\d|@|https?:\/\//i.test(text)) return null;
  if (GENERIC_PHONE_LABELS.has(text.toLowerCase())) return null;
  return text.slice(0, 100);
}

function labelAroundPhone(segment, matchStart, matchEnd) {
  const after = segment.slice(matchEnd);
  const parenAfter = after.match(/^\s*\(([^()]{1,80})\)/);
  if (parenAfter) {
    const cleaned = cleanContactLabel(parenAfter[1]);
    if (cleaned) return cleaned;
  }
  const before = segment.slice(0, matchStart);
  const prefixMatch = before.match(/(?:^|[,;/|])\s*([A-Za-z][A-Za-z.' -]{1,60})\s*[:\-–—]?\s*$/);
  if (prefixMatch) {
    const cleaned = cleanContactLabel(prefixMatch[1]);
    if (cleaned) return cleaned;
  }
  const trailingWord = after.match(/^\s*[-–—:]?\s*([A-Za-z][A-Za-z.' -]{1,40})\s*$/);
  if (trailingWord) {
    const cleaned = cleanContactLabel(trailingWord[1]);
    if (cleaned) return cleaned;
  }
  return null;
}

function normalizeCandidatePhone(rawChunk, isOwnNumber) {
  const withoutExt = String(rawChunk || '').replace(EXT_TAIL_RE, '').trim();
  if (!withoutExt) return null;
  const e164 = toE164(withoutExt);
  if (!e164 || !isLikelyE164(e164) || isImpossibleNanpPhone(e164)) return null;
  if (isOwnNumber(e164)) return null;
  return e164;
}

/**
 * Extracts all valid, deduplicated E.164 phone numbers (plus any adjacent
 * person name label) from a classifier phone string such as:
 *   "941-555-0101 (Alex); 941-555-0102 (Jordan)"
 * Filters out Waves's own numbers and impossible NANP numbers.
 */
function parseExtractedPhones(rawPhone, { isOwnNumber = defaultIsOwnNumber } = {}) {
  const text = String(rawPhone || '').trim();
  if (!text) return [];
  const segments = text.split(/[;\n|]/).map((s) => s.trim()).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const segment of segments) {
    PHONE_MATCH_RE.lastIndex = 0;
    let match;
    while ((match = PHONE_MATCH_RE.exec(segment)) !== null) {
      const e164 = normalizeCandidatePhone(match[0], isOwnNumber);
      if (!e164) continue;
      const key = phoneIdentityKey(e164);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const label = labelAroundPhone(segment, match.index, match.index + match[0].length);
      out.push({ phone: e164, label });
    }
  }
  return out;
}

function phoneLast10sFromParsed(parsedPhones) {
  const keys = [];
  const seen = new Set();
  for (const item of parsedPhones || []) {
    const ten = nanpNationalDigits(item.phone);
    if (ten && !seen.has(ten)) {
      seen.add(ten);
      keys.push(ten);
    }
  }
  return keys;
}

function extractedPhoneLast10s(rawPhone, opts) {
  return phoneLast10sFromParsed(parseExtractedPhones(rawPhone, opts));
}

function phoneMatchDigitsFromParsed(parsedPhones) {
  const seen = new Set();
  const digits = [];
  for (const item of parsedPhones || []) {
    for (const d of phoneMatchDigits(item.phone)) {
      if (!seen.has(d)) {
        seen.add(d);
        digits.push(d);
      }
    }
  }
  return digits;
}

function parseSingleNameCandidate(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) return { firstName: '', lastName: '', note: null };
  const segments = raw.split(/[;\n]/).map((s) => s.trim()).filter(Boolean);
  let primary = (segments[0] || '').replace(/^"+|"+$/g, '').trim();
  const notes = [];
  const trailing = primary.match(TRAILING_PAREN_RE);
  if (trailing) {
    const trailingNote = trailing[1].trim();
    if (trailingNote) notes.push(trailingNote);
    primary = primary.slice(0, primary.length - trailing[0].length).trim();
  }
  if (segments.length > 1) {
    notes.push(...segments.slice(1));
  }
  // Remove inline nickname parentheses ("Alex (Alexander) Rivera" -> "Alex Rivera").
  primary = primary.replace(INLINE_PAREN_RE, ' ').replace(/\s+/g, ' ').trim();
  const parts = primary.split(' ').filter(Boolean);
  const firstName = (parts[0] || '').slice(0, 100);
  const lastName = parts.slice(1).join(' ').slice(0, 100);
  const note = notes.length ? notes.join('; ').slice(0, 250) : null;
  return { firstName, lastName, note };
}

/**
 * Cleans classifier person names so role notes or secondary contacts never get
 * dumped into `leads.last_name` (e.g. "Casey Morgan (assistant to homeowner Pat Quinn)").
 */
function parseExtractedPersonName(rawName, fallbackFromName = '') {
  const primary = parseSingleNameCandidate(rawName);
  if (primary.firstName) return primary;
  const fallback = parseSingleNameCandidate(fallbackFromName);
  if (fallback.firstName) {
    return {
      firstName: fallback.firstName,
      lastName: fallback.lastName,
      note: primary.note || fallback.note,
    };
  }
  return { firstName: 'Unknown', lastName: '', note: primary.note || null };
}

function stripAddressCommentary(rawAddress) {
  return String(rawAddress || '')
    .trim()
    .replace(TRAILING_PAREN_RE, '')
    .replace(TRAILING_COUNTRY_RE, '')
    .trim();
}

function parseCommaFreeAddress(cleaned) {
  const rawParsed = parseRawAddress(cleaned);
  let line1 = rawParsed.line1 || null;
  let city = rawParsed.city || null;
  if (city && BARE_DIRECTIONAL_RE.test(city)) {
    line1 = line1 ? `${line1} ${city.toUpperCase()}` : city;
    city = null;
  } else if (city) {
    const dirLead = city.match(LEADING_DIRECTIONAL_RE);
    if (dirLead && line1) {
      line1 = `${line1} ${dirLead[1].toUpperCase()}`;
      city = dirLead[2].trim() || null;
    }
  }
  return {
    address: line1 ? line1.slice(0, 255) : null,
    city: city ? city.slice(0, 120) : null,
    state: rawParsed.state || null,
    zip: rawParsed.zip ? rawParsed.zip.slice(0, 20) : null,
  };
}

/**
 * Splits an extracted address string into structured street/city/state/zip
 * fields. Strips trailing parenthetical neighborhood commentary and avoids
 * writing city-only or bare-ZIP strings into the street-address column.
 */
function parseExtractedAddressFields(rawAddress, parseExtractedAddress) {
  const cleaned = stripAddressCommentary(rawAddress);
  if (!cleaned) return { address: null, city: null, state: null, zip: null };

  const parts = cleaned.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 1 && CITY_ONLY_TAIL_RE.test(cleaned)) {
    const zip = (cleaned.match(/\b\d{5}\b/) || [null])[0];
    const state = /\bFL(?:ORIDA)?\b/i.test(cleaned) ? 'FL' : null;
    return { address: null, city: null, state, zip };
  }
  const rest = parts.slice(1);
  if (parts.length >= 2 && !/\d/.test(parts[0]) && rest.every((p) => CITY_ONLY_TAIL_RE.test(p))) {
    const zip = (cleaned.match(/\b\d{5}\b/) || [null])[0];
    const state = rest.some((p) => /\bFL(?:ORIDA)?\b/i.test(p)) ? 'FL' : null;
    return { address: null, city: parts[0].slice(0, 120), state, zip };
  }
  if (parts.length === 1 && /\d/.test(cleaned) && COMMA_FREE_STATE_ZIP_RE.test(cleaned)) {
    return parseCommaFreeAddress(cleaned);
  }
  const parsed = parseExtractedAddress(cleaned);
  return {
    address: parsed.line1 ? parsed.line1.slice(0, 255) : null,
    city: parsed.city ? parsed.city.slice(0, 120) : null,
    state: parsed.state || null,
    zip: parsed.zip ? parsed.zip.slice(0, 20) : null,
  };
}

function pickSecondaryContact(parsedPhones, existingPrimaryPhone, existingSecondaryPhone, existingOtherPhones = []) {
  if (String(existingSecondaryPhone || '').trim()) return null;
  const primaryKey = phoneIdentityKey(existingPrimaryPhone);
  if (!primaryKey) return null;
  if (!Array.isArray(parsedPhones) || !parsedPhones.length) return null;
  const knownKeys = new Set([primaryKey]);
  for (const other of existingOtherPhones || []) {
    const key = phoneIdentityKey(other);
    if (key) knownKeys.add(key);
  }
  const candidate = parsedPhones.find((item) => {
    const key = phoneIdentityKey(item.phone);
    return key && !knownKeys.has(key);
  });
  if (!candidate) return null;
  return { phone: candidate.phone, name: candidate.label || null };
}

function embeddedAddressParts(streetValue) {
  const raw = String(streetValue || '').trim();
  if (!raw) return { street: '', city: '', state: '', zip: '' };
  const unitSplit = splitStreetLineUnitParts(raw);
  const hasCommaTail = Boolean(unitSplit.tail);
  const hasCommaFreeLocality = !raw.includes(',') && /\s(?:fl|florida)\.?(?:\s+\d{5}(?:-\d{4})?)?$/i.test(raw);
  if (!hasCommaTail && !hasCommaFreeLocality) {
    return { street: unitSplit.street || raw, city: '', state: '', zip: '' };
  }
  const parsed = parseRawAddress(raw);
  return {
    street: parsed.line1 || unitSplit.street || raw,
    city: String(parsed.city || '').trim(),
    state: String(parsed.state || '').trim(),
    zip: String(parsed.zip || '').trim(),
  };
}

function canonicalStreetKey(rawStreet) {
  const embedded = embeddedAddressParts(rawStreet);
  const streetPart = String(embedded.street || '').split(',')[0].trim();
  if (!streetPart) return '';
  const { street } = splitStreetLineUnit(streetPart);
  return normalizeStreetLine(street || streetPart)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasDigitStreet(value) {
  return /\d/.test(String(value || '').trim());
}

function hasAddressConflict(liveRecord, streetCol, parsedAddr) {
  const embedded = embeddedAddressParts(liveRecord[streetCol]);
  const existingCity = String(liveRecord.city || embedded.city || '').trim().toLowerCase();
  const parsedCity = String(parsedAddr.city || '').trim().toLowerCase();
  if (existingCity && parsedCity && existingCity !== parsedCity) return true;
  const existingState = String(liveRecord.state || embedded.state || '').trim().toUpperCase();
  const parsedState = String(parsedAddr.state || '').trim().toUpperCase();
  if (existingState && parsedState && existingState !== parsedState) return true;
  const existingZip = String(liveRecord.zip || embedded.zip || '').trim().slice(0, 5);
  const parsedZip = String(parsedAddr.zip || '').trim().slice(0, 5);
  if (existingZip && parsedZip && existingZip !== parsedZip) return true;
  return false;
}

function senderMatchesRecordAndExtraction(email, recordEmail, extractedEmail) {
  const senderEmail = normalizeAddress(email?.from_address);
  if (!senderEmail) return false;
  if (normalizeAddress(recordEmail) !== senderEmail) return false;
  const extractedNorm = normalizeAddress(extractedEmail);
  if (extractedNorm && extractedNorm !== senderEmail) return false;
  return true;
}

function canBackfillExistingRecord(email, { automatedSender = false, confidence = 0, minConfidence = 0.7 } = {}) {
  if (!email || automatedSender) return false;
  if (!Number.isFinite(Number(confidence)) || Number(confidence) < minConfidence) return false;
  const senderDomain = domainFromAddress(email.from_address);
  if (!senderDomain || !email.authentication_results) return false;
  const { hasAlignedAuth } = require('./inbox-hygiene');
  return hasAlignedAuth(email.authentication_results, senderDomain, { strict: true });
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return { ...value };
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function isBlank(value) {
  return !String(value || '').trim();
}

function matchesExistingStreet(liveRecord, streetCol, parsedAddr) {
  const existingStreet = liveRecord[streetCol];
  if (isBlank(existingStreet)) return true;
  const existingKey = canonicalStreetKey(existingStreet);
  const parsedKey = canonicalStreetKey(parsedAddr.address);
  if (!existingKey || !parsedKey || existingKey !== parsedKey) return false;
  const existingLine2 = streetCol === 'address_line1' ? liveRecord.address_line2 : '';
  const existingUnit = premiseUnitKey(existingStreet, existingLine2);
  const parsedUnit = premiseUnitKey(parsedAddr.address, '');
  if (existingUnit && parsedUnit && existingUnit !== parsedUnit) return false;
  return true;
}

function buildAddressColumnPatch(liveRecord, streetCol, parsedAddr, { includeState = false } = {}) {
  if (!parsedAddr || hasAddressConflict(liveRecord, streetCol, parsedAddr)) return {};
  const patch = {};
  if (isBlank(liveRecord[streetCol]) && hasDigitStreet(parsedAddr.address)) {
    patch[streetCol] = parsedAddr.address.slice(0, 255);
  }
  if (!matchesExistingStreet(liveRecord, streetCol, parsedAddr)) return patch;
  if (isBlank(liveRecord.city) && parsedAddr.city) patch.city = parsedAddr.city.slice(0, 120);
  if (includeState && isBlank(liveRecord.state) && parsedAddr.state) patch.state = parsedAddr.state.slice(0, 20);
  if (isBlank(liveRecord.zip) && parsedAddr.zip) patch.zip = parsedAddr.zip.slice(0, 20);
  return patch;
}

function buildLeadBackfillPatch(liveLead, parsed) {
  const patch = buildAddressColumnPatch(liveLead, 'address', parsed.address, { includeState: false });
  const primaryPhone = parsed.phones[0]?.phone || null;
  if (!String(liveLead.phone || '').trim() && primaryPhone) {
    patch.phone = primaryPhone;
  }
  const effectivePrimary = patch.phone || liveLead.phone;
  const existingData = parseJsonObject(liveLead.extracted_data);
  const secondary = pickSecondaryContact(parsed.phones, effectivePrimary, existingData.secondary_contact?.phone);
  if (secondary && !existingData.secondary_contact) {
    patch.extracted_data = JSON.stringify({ ...existingData, secondary_contact: secondary });
  }
  return patch;
}

async function backfillLeadBlankFieldsInTrx(trx, liveLead, email, parsed, opts = {}) {
  if (!liveLead || !canBackfillExistingRecord(email, opts)) return liveLead;
  if (!senderMatchesRecordAndExtraction(email, liveLead.email, parsed.extractedEmail)) return liveLead;
  const patch = buildLeadBackfillPatch(liveLead, parsed);
  const heard = heardAboutFillIfEmpty(trx, { heardAbout: parsed.heardAbout });
  if (!Object.keys(patch).length && !heard.heard_about) return liveLead;
  await trx('leads').where({ id: liveLead.id }).update({ ...patch, ...heard, updated_at: new Date() });
  return { ...liveLead, ...patch };
}

async function phoneBelongsToOtherCustomer(trx, phone, excludeCustomerId) {
  const digitsList = phoneMatchDigits(phone);
  if (!digitsList.length) return false;
  const placeholders = digitsList.map(() => '?').join(', ');
  const row = await trx('customers')
    .whereNull('deleted_at')
    .whereNot('id', excludeCustomerId)
    .where(function () {
      CUSTOMER_PHONE_COLS.forEach((col, idx) => {
        const sql = `regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g') IN (${placeholders})`;
        idx === 0 ? this.whereRaw(sql, digitsList) : this.orWhereRaw(sql, digitsList);
      });
    })
    .first('id');
  return Boolean(row);
}

function primaryPropertyCompatible(primary, parsedAddr) {
  if (!primary) return true;
  if (hasAddressConflict(primary, 'address_line1', parsedAddr)) return false;
  return matchesExistingStreet(primary, 'address_line1', parsedAddr);
}

async function resolveCustomerAddressPatch(trx, live, parsedAddr) {
  const addressPatch = buildAddressColumnPatch(live, 'address_line1', parsedAddr, { includeState: true });
  if (!Object.keys(addressPatch).length) return { addressPatch: {}, primary: null };
  const primary = await trx('customer_properties')
    .where({ customer_id: live.id, is_primary: true, active: true })
    .first();
  if (!primaryPropertyCompatible(primary, parsedAddr)) {
    return { addressPatch: {}, primary: null };
  }
  return { addressPatch, primary };
}

async function resolveCustomerPhonePatch(trx, live, parsedPhones) {
  const patch = {};
  const primaryPhone = parsedPhones[0]?.phone || null;
  if (isBlank(live.phone) && primaryPhone && !(await phoneBelongsToOtherCustomer(trx, primaryPhone, live.id))) {
    patch.phone = primaryPhone;
  }
  const effectivePrimary = patch.phone || live.phone;
  const existingServicePhones = [
    live.service_contact_phone,
    live.service_contact2_phone,
    live.service_contact3_phone,
  ];
  const secondary = pickSecondaryContact(
    parsedPhones,
    effectivePrimary,
    live.secondary_phone,
    existingServicePhones,
  );
  if (secondary && !(await phoneBelongsToOtherCustomer(trx, secondary.phone, live.id))) {
    patch.secondary_phone = secondary.phone;
    if (isBlank(live.secondary_contact_name) && secondary.name) {
      patch.secondary_contact_name = secondary.name.slice(0, 100);
    }
  }
  return patch;
}

async function syncBackfilledPrimaryProperty(trx, live, patch, primary) {
  if (!primary) return;
  const after = { ...live, ...patch };
  const syncRow = {
    ...after,
    address_line1: after.address_line1 || primary.address_line1 || null,
    city: after.city || primary.city || null,
    state: after.state || primary.state || null,
    zip: after.zip || primary.zip || null,
  };
  await require('../customer-properties').syncPrimaryAddress(syncRow, trx);
}

/**
 * Fills ONLY blank contact fields on a matched live customer row after strict
 * aligned SMTP auth + sender email ownership verification. Never overwrites
 * populated values, never claims a phone held by another customer, keeps the
 * primary `customer_properties` row in sync on address backfill, and never
 * touches consent-bearing service_contact_* SMS slots.
 */
async function backfillCustomerBlankFields(customerId, email, parsed, opts = {}) {
  if (!customerId || !canBackfillExistingRecord(email, opts)) return { updated: false, fields: [] };
  const senderEmail = normalizeAddress(email.from_address);
  if (!senderEmail) return { updated: false, fields: [] };
  const extractedNorm = normalizeAddress(parsed.extractedEmail);
  if (extractedNorm && extractedNorm !== senderEmail) return { updated: false, fields: [] };
  try {
    return await db.transaction(async (trx) => {
      const live = await trx('customers')
        .where({ id: customerId })
        .whereNull('deleted_at')
        .forUpdate()
        .first();
      if (!live || !senderMatchesRecordAndExtraction(email, live.email, parsed.extractedEmail)) {
        return { updated: false, fields: [] };
      }
      const { addressPatch, primary } = await resolveCustomerAddressPatch(trx, live, parsed.address);
      const phonePatch = await resolveCustomerPhonePatch(trx, live, parsed.phones);
      const patch = { ...addressPatch, ...phonePatch };
      const fields = Object.keys(patch);
      if (!fields.length) return { updated: false, fields: [] };
      await trx('customers').where({ id: live.id }).update({ ...patch, updated_at: new Date() });
      if (Object.keys(addressPatch).length) {
        await syncBackfilledPrimaryProperty(trx, live, patch, primary);
      }
      logger.info(`[email-contact-intake] Backfilled blank customer fields on ${live.id}: ${fields.join(', ')}`);
      return { updated: true, fields };
    });
  } catch (err) {
    logger.warn(`[email-contact-intake] Customer backfill skipped for ${customerId}: ${err.code || err.name || 'error'}`);
    return { updated: false, fields: [] };
  }
}

module.exports = {
  parseExtractedPhones,
  phoneLast10sFromParsed,
  extractedPhoneLast10s,
  phoneMatchDigitsFromParsed,
  parseExtractedPersonName,
  stripAddressCommentary,
  parseExtractedAddressFields,
  pickSecondaryContact,
  senderMatchesRecordAndExtraction,
  canBackfillExistingRecord,
  buildLeadBackfillPatch,
  backfillLeadBlankFieldsInTrx,
  backfillCustomerBlankFields,
};
