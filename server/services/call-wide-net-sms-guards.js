'use strict';

/**
 * Shared safety guards for Phase 2a wide-net gated call SMS offers
 * (owner 2026-12-18 "go all", ships DARK behind 4 separate OFF gates).
 *
 * Enforces:
 *   - Caller-local-time 8 AM-8 PM quiet hours (NANP area-code timezone map for
 *     snowbirds) AND 8 AM-8 PM ET window (`isWithinSendWindowET`).
 *   - Max 2 outbound touches per 24 hours per phone number.
 *   - Unsigned "Waves" brand copy (never "Waves Pest Control", never owner name).
 *   - ASR-garbled first-name filter (drops dubious names cleanly).
 *   - Positive SWFL served territory check (ZIP_TO_CITY / CITY_TO_LOCATION + excluded-localities).
 *   - Permanent STOP (`messaging_suppression`), DNC & past-decline vetoes
 *     (`callVetoesForNumber`), plus fail-closed `sms_declined` check.
 *   - Max 1 open question per phone (wide-net offers, active cancel_autofill_campaigns,
 *     and recent interactive/reminder SMS).
 *   - Missed-call dedupe against live `GATE_MISSED_CALL_TEXT_BACK`
 *     (`missed_call_text_claims` + `voicemail_sms_claims`).
 *   - Single booked visit per call ID.
 */

const { isWithinSendWindowET } = require('./messaging/send-window');
const { deliveredTexts, callVetoesForNumber } = require('./messaging/auto-text-holds');
const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');
const { normalizeGsmPunctuation } = require('./messaging/gsm-normalize');
const { phoneIdentitySql } = require('./sms-response-policy');
const { ZIP_TO_CITY, zipToCity } = require('../utils/zip-to-city');
const { CITY_TO_LOCATION } = require('../config/locations');
const { isExcludedLocality, isExcludedZip, sharedZipNeedsCity, normalizeLocality } = require('./excluded-localities');
const { toE164, isValidNanpNumber, phoneIdentityKey } = require('../utils/phone');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { getAppointmentContacts, SERVICE_CONTACT_COLUMNS } = require('./customer-contact');

const DIRECT_CALLER_PHONE_COLS = ['phone', 'secondary_phone'];
const SLOT_CALLER_PHONE_COLS = ['service_contact_phone', 'service_contact2_phone', 'service_contact3_phone'];
const UNAUTHORIZED_CALLER_RELATIONSHIPS = new Set([
  'property_manager', 'real_estate_agent', 'lender', 'hoa_board_member',
  'employee', 'other', 'home_buyer', 'family_member', 'tenant',
]);

const MAX_TOUCHES_24H = 2;
const QUIET_START_HOUR = 8;
const QUIET_END_HOUR = 20;
const INTERACTIVE_COMPETING_SMS_TYPES = [
  'cancel_autofill_offer',
  'reschedule_offer',
  'reschedule_link',
  'review_checkin',
  'review_request',
  'appointment_reminder',
  'appointment_reminder_24h',
  'call_booking_link_text',
  'voicemail_quote_link',
  'missed_call_text_back',
  'call_route_slot_offer',
  'call_address_clarify',
];

const SERVED_TOWN_SET = new Set(
  [...Object.values(ZIP_TO_CITY || {}), ...Object.keys(CITY_TO_LOCATION || {})]
    .map((c) => normalizeLocality(c))
    .filter((c) => c && !isExcludedLocality(c)),
);

const TZ_BY_AREA_CODE_GROUPS = [
  ['America/Los_Angeles', [
    '206', '209', '213', '236', '250', '253', '279', '310', '323', '341', '360', '408', '415', '424', '425', '442',
    '458', '503', '509', '510', '530', '541', '559', '562', '564', '604', '619', '626', '628', '650', '657', '661',
    '669', '672', '702', '707', '714', '725', '747', '760', '775', '778', '805', '818', '820', '831', '858', '909',
    '916', '925', '949', '951', '971',
  ]],
  ['America/Phoenix', ['480', '520', '602', '623', '928']],
  ['America/Denver', [
    '208', '303', '307', '385', '403', '406', '435', '505', '575', '587', '605', '719', '720', '780', '801', '825',
    '915', '970', '983', '986',
  ]],
  ['America/Chicago', [
    '204', '205', '210', '214', '217', '218', '219', '224', '225', '228', '251', '254', '256', '262', '270', '281',
    '306', '309', '312', '314', '316', '318', '319', '320', '325', '331', '334', '337', '346', '361', '364', '402',
    '405', '409', '414', '417', '430', '431', '432', '469', '479', '501', '504', '507', '512', '515', '531', '534',
    '539', '563', '573', '580', '601', '608', '612', '615', '618', '620', '629', '630', '636', '641', '651', '660',
    '662', '682', '701', '708', '712', '713', '715', '726', '731', '737', '763', '769', '773', '779', '785', '806',
    '812', '815', '816', '817', '830', '832', '847', '850', '870', '901', '903', '913', '918', '920', '931', '936',
    '938', '940', '945', '952', '956', '972', '979', '985',
  ]],
  ['America/Anchorage', ['907']],
  ['Pacific/Honolulu', ['808']],
];

const AREA_CODE_TZ = new Map();
for (const [tz, codes] of TZ_BY_AREA_CODE_GROUPS) {
  for (const code of codes) AREA_CODE_TZ.set(code, tz);
}

const DISALLOWED_NAME_WORDS = new Set([
  'caller', 'unknown', 'customer', 'client', 'sir', 'maam', 'madam', 'wireless',
  'unavailable', 'anonymous', 'restricted', 'private', 'spam', 'waves', 'pest',
  'lawn', 'none', 'null', 'undefined', 'user', 'name', 'hello', 'hey', 'there',
]);
const BRAND_VIOLATION_RE = /\bwaves\s+pest\s+control\b|\badam\b|\bbenetti\b/i;

function phoneLast10(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : null;
}

function normalizeUsSmsPhone(phone) {
  const e164 = toE164(String(phone || ''));
  if (!e164 || !e164.startsWith('+1') || !isValidNanpNumber(e164)) return null;
  const identityKey = phoneIdentityKey(e164);
  if (!identityKey || identityKey.length !== 10) return null;
  return { e164, last10: identityKey, identityKey };
}

function parseJsonObj(val) {
  if (!val) return null;
  if (typeof val === 'object') return val;
  try { return JSON.parse(val); } catch { return null; }
}

function sameCanonicalPhone(storedPhone, targetIdentityKey) {
  if (!targetIdentityKey || !storedPhone) return false;
  return phoneIdentityKey(String(storedPhone)) === targetIdentityKey;
}

function isDirectAccountHolderPhone(customer, identityKey) {
  if (!customer || customer.active === false || !identityKey) return false;
  return DIRECT_CALLER_PHONE_COLS.some((col) => sameCanonicalPhone(customer[col], identityKey));
}

function isUnconfirmedAutoLinkedSlot(customer, identityKey) {
  const prefs = parseJsonObj(customer && customer.service_preferences) || {};
  const autoEntries = [
    ...(Array.isArray(prefs.auto_linked_sms_slot_phones) ? prefs.auto_linked_sms_slot_phones : []),
    ...(Array.isArray(prefs.auto_linked_sms_contacts) ? prefs.auto_linked_sms_contacts : []),
  ];
  const isAuto = autoEntries.some((e) => sameCanonicalPhone(e && (e.phone_key || e.phone), identityKey));
  if (!isAuto) return false;
  const confirmed = Array.isArray(prefs.office_confirmed_slot_phones) ? prefs.office_confirmed_slot_phones : [];
  return !confirmed.some((e) => sameCanonicalPhone(e && (e.phone_key || e.phone), identityKey) && Boolean(e && e.by) && Boolean(e && e.at));
}

function isAuthorizedAccountCaller(customer, identityKey, extraction = null) {
  if (!customer || customer.active === false || !identityKey) return false;
  const caller = (extraction && extraction.caller) || {};
  if (caller.caller_id_disclaimed === true) return false;
  const rel = String(caller.relationship_to_property || '').trim().toLowerCase();
  if (rel && UNAUTHORIZED_CALLER_RELATIONSHIPS.has(rel)) return false;
  if (isDirectAccountHolderPhone(customer, identityKey)) return true;
  if (isUnconfirmedAutoLinkedSlot(customer, identityKey)) return false;
  return getAppointmentContacts(customer).some((c) => c.role !== 'primary' && sameCanonicalPhone(c.phone, identityKey));
}

function isEligibleCustomerFacingSmsLine(phoneNumber) {
  const norm = normalizeUsSmsPhone(phoneNumber);
  if (!norm) return null;
  const e164 = norm.e164;
  const cfg = TWILIO_NUMBERS.findByNumber(e164);
  if (!cfg || !TWILIO_NUMBERS.isCustomerFacingSmsLine(cfg, e164)) return null;
  if (TWILIO_NUMBERS.isTechLine(e164) || TWILIO_NUMBERS.isTechVoiceLine(e164)) return null;
  if (TWILIO_NUMBERS.isStaffForwardNumber(e164) || e164 === TWILIO_NUMBERS.tollFree?.number) return null;
  const alertLine = TWILIO_NUMBERS.internalAlertLine && TWILIO_NUMBERS.internalAlertLine();
  if (alertLine && e164 === alertLine.number) return null;
  return e164;
}

function resolveEligibleOutboundWavesLine(call, customer, offerKind) {
  const dialed = isEligibleCustomerFacingSmsLine(call && call.to_phone);
  if (dialed) return dialed;
  if (offerKind === 'missed_instant') return null;
  const locId = (customer && (customer.home_line_location_id || customer.nearest_location_id)) || null;
  const fallback = TWILIO_NUMBERS.getOutboundNumber(locId);
  return isEligibleCustomerFacingSmsLine(fallback);
}

const STREET_TOKEN_CANON = Object.freeze({
  street: 'st', avenue: 'ave', road: 'rd', drive: 'dr', lane: 'ln', court: 'ct',
  boulevard: 'blvd', place: 'pl', circle: 'cir', parkway: 'pkwy', terrace: 'ter',
  trail: 'trl', highway: 'hwy', north: 'n', south: 's', east: 'e', west: 'w',
  northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw',
  apartment: 'apt', suite: 'ste', building: 'bldg',
});

function normStreetKey(raw) {
  const clean = String(raw || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.split(' ').map((tok) => STREET_TOKEN_CANON[tok] || tok).join(' ');
}

function statedStreetOf(sa) {
  if (!sa || typeof sa !== 'object') return '';
  return String(sa.street_line_1 || sa.street_line1 || sa.address_line1 || sa.street || '').trim();
}

function statedUnitOf(sa) {
  if (!sa || typeof sa !== 'object') return '';
  return String(sa.street_line_2 || sa.street_line2 || sa.address_line2 || sa.unit || '').trim();
}

function streetMatchesCustomer(statedStreet, custStreet) {
  if (!statedStreet) return true;
  return statedStreet === custStreet;
}

function optionalFieldMatches(stated, onFile) {
  return !stated || !onFile || stated === onFile;
}

function propertiesMatchForBooking(statedAddr, customer) {
  const custStreet = normStreetKey(customer && customer.address_line1);
  if (!custStreet) return false;
  const sa = statedAddr || {};
  const statedStreet = normStreetKey(statedStreetOf(sa));
  const statedUnit = normStreetKey(statedUnitOf(sa));
  const custUnit = normStreetKey(customer.address_line2);
  if (statedUnit && statedUnit !== custUnit) return false;
  const statedZip = String(sa.postal_code || sa.zip || '').trim().slice(0, 5);
  const custZip = String(customer.zip || '').trim().slice(0, 5);
  return streetMatchesCustomer(statedStreet, custStreet)
    && optionalFieldMatches(statedZip, custZip)
    && optionalFieldMatches(normalizeLocality(sa.city || ''), normalizeLocality(customer.city || ''));
}

function addressSnapshotMatchesCustomer(snapshot, customer) {
  if (!snapshot || !customer) return false;
  if (normStreetKey(snapshot.address_line1) !== normStreetKey(customer.address_line1)) return false;
  if (normStreetKey(snapshot.address_line2) !== normStreetKey(customer.address_line2)) return false;
  if (normalizeLocality(snapshot.city) !== normalizeLocality(customer.city)) return false;
  if (String(snapshot.zip || '').slice(0, 5) !== String(customer.zip || '').slice(0, 5)) return false;
  if (snapshot.lat == null || snapshot.lng == null || customer.lat == null || customer.lng == null) return false;
  return Math.abs(Number(snapshot.lat) - Number(customer.lat)) < 0.001
    && Math.abs(Number(snapshot.lng) - Number(customer.lng)) < 0.001;
}

function isPositivelyServedTerritory(city, zip) {
  const cleanCity = String(city || '').trim();
  const cleanZip = String(zip || '').trim().slice(0, 5);
  if ((cleanCity && isExcludedLocality(cleanCity)) || (cleanZip && isExcludedZip(cleanZip))) return false;
  if (cleanZip && sharedZipNeedsCity(cleanCity, cleanZip, { trustInferred: false })) return false;
  const candidate = cleanCity || (cleanZip ? zipToCity(cleanZip) : '');
  if (!candidate) return false;
  const norm = normalizeLocality(candidate);
  return !isExcludedLocality(norm) && SERVED_TOWN_SET.has(norm);
}

function callerTimezoneForPhone(phone) {
  const last10 = phoneLast10(phone);
  if (!last10) return 'America/New_York';
  return AREA_CODE_TZ.get(last10.slice(0, 3)) || 'America/New_York';
}

function hourInTimezone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', hour12: false }).formatToParts(date);
  const raw = Number(parts.find((p) => p.type === 'hour')?.value);
  return raw === 24 ? 0 : raw;
}

function checkCallerAndEtQuietHours(phone, now = new Date()) {
  if (!isWithinSendWindowET(now)) {
    return { allowed: false, reason: 'et_quiet_hours', callerTz: callerTimezoneForPhone(phone) };
  }
  const callerTz = callerTimezoneForPhone(phone);
  const callerHour = hourInTimezone(now, callerTz);
  if (!Number.isFinite(callerHour) || callerHour < QUIET_START_HOUR || callerHour >= QUIET_END_HOUR) {
    return { allowed: false, reason: 'caller_quiet_hours', callerTz, callerHour };
  }
  return { allowed: true, reason: null, callerTz, callerHour };
}

function safeSmsFirstName(rawName) {
  const token = String(rawName || '').trim().split(/\s+/)[0] || '';
  if (!token || token.length < 2 || token.length > 18) return null;
  if (!/^[A-Za-z]+(?:-[A-Za-z]+)?$/.test(token)) return null;
  if (BRAND_VIOLATION_RE.test(token)) return null;
  const lower = token.toLowerCase();
  if (DISALLOWED_NAME_WORDS.has(lower)) return null;
  if (!/[aeiouy]/i.test(token) || /(.)\1\1/i.test(token)) return null;
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

function assertWavesSmsCopy(body) {
  const text = String(body || '').trim();
  if (!text) throw new Error('SMS copy is empty');
  if (!/\bWaves\b/.test(text)) throw new Error('SMS copy must identify Waves');
  if (BRAND_VIOLATION_RE.test(text)) throw new Error('SMS copy violates unsigned Waves brand rule');
  return normalizeGsmPunctuation(text);
}

const COPY_BUILDERS = Object.freeze({
  missed_instant: (greet) => `${greet}, this is Waves. Sorry we missed your call. Reply with what you need help with or a good time, and we will follow up right away.`,
  price_link: (greet, opts) => {
    const cleanUrl = stripSmsUrlScheme(String(opts.estimateUrl || '').trim());
    if (!cleanUrl) throw new Error('estimateUrl is required for price_link SMS');
    return `${greet}, this is Waves. Here is the pricing link from our call: ${cleanUrl} - reply here if you have any questions.`;
  },
  route_slot_offer: (greet, opts) => {
    const s1 = opts.slots?.[0]?.label;
    const s2 = opts.slots?.[1]?.label;
    if (!s1 || !s2) throw new Error('Two slot labels are required for route_slot_offer SMS');
    const svc = String(opts.serviceLabel || 'service').trim();
    return `${greet}, this is Waves. We have two nearby openings for ${svc}: reply 1 for ${s1} or 2 for ${s2} to book, or reply with another day that works.`;
  },
  address_clarify: (greet, opts) => {
    const when = String(opts.whenLabel || 'your visit').trim();
    return `${greet}, this is Waves. We have ${when} penciled in - could you reply with your street address so we can lock in your visit?`;
  },
  slot_booked: (greet, opts) => {
    const when = String(opts.whenLabel || 'your visit').trim();
    return `${greet}, this is Waves. You are booked for ${when}. Reply here if you need any changes.`;
  },
  slot_taken: (greet) => `${greet}, this is Waves. That opening was just filled - reply with another day or time that works and our team will get you scheduled.`,
});

function buildWideNetSmsCopy(kind, opts = {}) {
  const builder = COPY_BUILDERS[kind];
  if (!builder) throw new Error(`Unsupported wide-net SMS kind: ${kind}`);
  const first = safeSmsFirstName(opts.firstName);
  const greet = first ? `Hi ${first}` : 'Hi';
  return assertWavesSmsCopy(builder(greet, opts));
}

async function countRecentOutboundTouches24h(db, last10, now = new Date(), { excludeOfferId = null } = {}) {
  const since = new Date(now.getTime() - 24 * 3600 * 1000);
  let offerQ = db('call_wide_net_sms_offers')
    .where({ phone_last10: last10 })
    .whereIn('status', ['reserved', 'uncertain'])
    .where('created_at', '>=', since);
  if (excludeOfferId) offerQ = offerQ.whereNot('id', excludeOfferId);
  const [smsRow, offerRow] = await Promise.all([
    deliveredTexts(db)
      .where({ direction: 'outbound' })
      .where('created_at', '>=', since)
      .whereRaw(`${phoneIdentitySql('to_phone')} = ?`, [last10])
      .count('* as cnt')
      .first(),
    offerQ.count('* as cnt').first(),
  ]);
  return Number(smsRow?.cnt || 0) + Number(offerRow?.cnt || 0);
}

// messaging_suppression is keyed on phone (no id column).
async function hasActiveSuppression(db, phoneE164, last10) {
  const row = await db('messaging_suppression')
    .where({ active: true })
    .where((q) => q.where({ phone: phoneE164 }).orWhereRaw(`${phoneIdentitySql('phone')} = ?`, [last10]))
    .first('phone', 'reason');
  return row ? (row.reason || 'suppressed') : null;
}

async function checkSmsVetoes(db, phone, { extraction = null } = {}) {
  const norm = normalizeUsSmsPhone(phone);
  if (!norm) return 'invalid_phone';
  if (extraction && typeof extraction === 'object') {
    const consent = extraction.consent || {};
    if (typeof consent.sms_declined !== 'boolean') return 'sms_refusal_unrecorded';
    if (consent.sms_declined === true) return 'sms_declined_on_call';
    if (consent.do_not_contact_request === true) return 'do_not_contact_on_call';
  }
  const suppressionReason = await hasActiveSuppression(db, norm.e164, norm.last10);
  if (suppressionReason) return `suppressed:${suppressionReason}`;
  const vetoes = await callVetoesForNumber(norm.e164, { dbi: db });
  if (vetoes.doNotContact) return 'asked_not_to_be_contacted';
  if (vetoes.smsDeclined) return 'said_no_texts_past_call';
  return null;
}

function rowHasActionableRescheduleOptions(row) {
  const notes = parseJsonObj(row && row.notes);
  return Boolean(notes && (notes.option1 || notes.option2));
}

async function hasPendingRescheduleOffer(db, customerId, now = new Date()) {
  if (!customerId) return false;
  const since = new Date(now.getTime() - 7 * 86400 * 1000);
  const rows = await db('reschedule_log')
    .where({ customer_id: customerId })
    .whereNull('customer_response')
    .where('created_at', '>', since)
    .orderBy('created_at', 'desc')
    .select('id', 'notes');
  return (rows || []).some(rowHasActionableRescheduleOptions);
}

// cancel_autofill_offers expiration lives on cancel_autofill_campaigns.expires_at.
async function hasCompetingOpenQuestion(db, last10, now = new Date(), { excludeOfferId = null, customerId = null } = {}) {
  const since = new Date(now.getTime() - 24 * 3600 * 1000);
  let openOfferQ = db('call_wide_net_sms_offers')
    .where({ phone_last10: last10 })
    .whereIn('status', ['reserved', 'sent', 'uncertain'])
    .where((q) => q.whereNull('expires_at').orWhere('expires_at', '>', now));
  if (excludeOfferId) openOfferQ = openOfferQ.whereNot('id', excludeOfferId);
  const [openOffer, openAutofill, recentPrompt, openReschedule] = await Promise.all([
    openOfferQ.first('id'),
    db('cancel_autofill_offers as o')
      .join('cancel_autofill_campaigns as c', 'c.id', 'o.campaign_id')
      .where({ 'o.phone_last10': last10, 'c.status': 'open' })
      .whereIn('o.status', ['pending_send', 'sending', 'sent'])
      .where('c.expires_at', '>', now)
      .first('o.id'),
    deliveredTexts(db)
      .where({ direction: 'outbound' })
      .whereIn('message_type', INTERACTIVE_COMPETING_SMS_TYPES)
      .where('created_at', '>=', since)
      .whereRaw(`${phoneIdentitySql('to_phone')} = ?`, [last10])
      .first('id'),
    customerId ? hasPendingRescheduleOffer(db, customerId, now) : Promise.resolve(false),
  ]);
  return Boolean(openOffer || openAutofill || recentPrompt || openReschedule);
}

// Atomic cross-sender missed-call claim matching missed-call-text-back.js:
// takes missed_call_text_claims ('dispatching') BEFORE reading voicemail_sms_claims.
async function acquireMissedCallAtomicClaim(db, { phoneE164, last10, callLogId }) {
  const inserted = await db('missed_call_text_claims')
    .insert({ phone: phoneE164, outcome: 'dispatching', call_log_id: callLogId || null })
    .onConflict('phone')
    .ignore()
    .returning('phone');
  if (!inserted || !inserted.length) return { claimed: false, reason: 'missed_call_lane_claimed' };
  const vmClaim = await db('voicemail_sms_claims').whereRaw(`${phoneIdentitySql('phone')} = ?`, [last10]).first('phone');
  if (vmClaim) {
    await db('missed_call_text_claims').where({ phone: phoneE164, outcome: 'dispatching' }).del();
    return { claimed: false, reason: 'voicemail_lane_claimed' };
  }
  return { claimed: true, reason: null };
}

// Retain the claim for every outcome except definitive 'not_sent' (classifyDeliveryCertainty returns 'unknown' on uncertain).
async function settleMissedCallAtomicClaim(db, { phoneE164, certainty }) {
  if (certainty === 'not_sent') {
    await db('missed_call_text_claims').where({ phone: phoneE164, outcome: 'dispatching' }).del();
    return;
  }
  const outcome = certainty === 'sent' ? 'sent' : 'uncertain';
  await db('missed_call_text_claims').where({ phone: phoneE164, outcome: 'dispatching' }).update({ outcome });
}

async function hasMissedCallLaneClaim(db, last10, call) {
  const meta = (call && typeof call.metadata === 'object' ? call.metadata : null) || {};
  if (meta.missed_call_text_outcome === 'sent' || meta.missed_call_text_leased_at) return true;
  const [missedClaim, vmClaim] = await Promise.all([
    db('missed_call_text_claims').whereRaw(`${phoneIdentitySql('phone')} = ?`, [last10]).first('phone'),
    db('voicemail_sms_claims').whereRaw(`${phoneIdentitySql('phone')} = ?`, [last10]).first('phone'),
  ]);
  return Boolean(missedClaim || vmClaim);
}

async function hasNewerAnsweredCall(db, last10, callStart) {
  if (!last10 || !callStart) return false;
  const row = await db('call_log')
    .where('created_at', '>', callStart)
    .where((q) => q.whereRaw(`${phoneIdentitySql('from_phone')} = ?`, [last10]).orWhereRaw(`${phoneIdentitySql('to_phone')} = ?`, [last10]))
    .where((q) => q.where({ answered_by: 'human' }).orWhere('duration_seconds', '>=', 30))
    .first('id');
  return Boolean(row);
}

async function findDirectCallBooking(db, callId) {
  if (!callId) return false;
  const [visit, offer] = await Promise.all([
    db('scheduled_services')
      .where({ source_call_log_id: callId })
      .whereNotIn('status', ['cancelled', 'rescheduled'])
      .first('id'),
    db('call_wide_net_sms_offers')
      .where({ call_log_id: callId })
      .whereNotNull('booked_service_id')
      .first('id'),
  ]);
  return Boolean(visit || offer);
}

async function callAlreadyHasBookedVisit(db, callId, opts = {}) {
  const { customerId = null, since = null, phone = null } = opts || {};
  if (await findDirectCallBooking(db, callId)) return true;
  if (!since || (!customerId && !phone)) return false;
  const { bookedSinceCall } = require('./call-booking-link-text');
  return Boolean(await bookedSinceCall(db, customerId, new Date(since), phone));
}

module.exports = {
  MAX_TOUCHES_24H,
  QUIET_START_HOUR,
  QUIET_END_HOUR,
  INTERACTIVE_COMPETING_SMS_TYPES,
  DIRECT_CALLER_PHONE_COLS,
  SLOT_CALLER_PHONE_COLS,
  SERVICE_CONTACT_COLUMNS,
  UNAUTHORIZED_CALLER_RELATIONSHIPS,
  normStreetKey,
  phoneLast10,
  normalizeUsSmsPhone,
  sameCanonicalPhone,
  isDirectAccountHolderPhone,
  isAuthorizedAccountCaller,
  isEligibleCustomerFacingSmsLine,
  resolveEligibleOutboundWavesLine,
  statedStreetOf,
  propertiesMatchForBooking,
  addressSnapshotMatchesCustomer,
  isPositivelyServedTerritory,
  callerTimezoneForPhone,
  hourInTimezone,
  checkCallerAndEtQuietHours,
  safeSmsFirstName,
  assertWavesSmsCopy,
  buildWideNetSmsCopy,
  countRecentOutboundTouches24h,
  hasActiveSuppression,
  checkSmsVetoes,
  hasPendingRescheduleOffer,
  hasCompetingOpenQuestion,
  acquireMissedCallAtomicClaim,
  settleMissedCallAtomicClaim,
  hasMissedCallLaneClaim,
  hasNewerAnsweredCall,
  callAlreadyHasBookedVisit,
};
