'use strict';

// Gated Call CRM Address-Match Auto-Link (GATE_CALL_CRM_ADDRESS_LINK='off'|'shadow'|'true', $0/mo).
// Resolves unknown-caller inbound calls by stated street address across customers + active
// customer_properties, holding pending links ONLY in service_preferences.auto_linked_sms_contacts.
const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { CUSTOMER_STAGES } = require('./customer-stages');
const { statedAddressCorroborates, operatorClosedCard } = require('./call-family-name-link');
const { isMembershipCustomerRow } = require('./waveguard-existing-services');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const { recordAuditEvent } = require('./audit-log');
const { normalizeNamePart, sameFirstName } = require('../utils/name-match');
const { KNOWN_CALLER_PHONE_COLS, voiceKnownCallerPhoneClause } = require('../utils/known-caller-phone');
const { phoneIdentityKey, phoneMatchDigits, isImpossibleNanpPhone, toE164 } = require('../utils/phone');
const { premiseUnitKey, unitLineValueKey, normalizeUnitLine, unitAnywhereOnLine } = require('../utils/address-normalizer');
const { combinedUnitsOnFile } = require('../utils/combined-units');
const { buyerOrMoveInVeto, splitTurns } = require('./call-move-in-veto');

const AUTO_LINK_SOURCE = 'call_crm_address_link';
const AUDIT_ACTION = 'call.crm_address_auto_link';
const MAX_AUTO_LINKED_CONTACTS = 5;
const MAX_ADDRESS_ROWS = 500;
const VOID_INVOICE_STATUSES = ['void', 'cancelled', 'written_off'];
const SKIPPED_CALL_NATURES = new Set(['job_applicant', 'vendor_or_partner', 'spam', 'spam_solicitation', 'robocall', 'silent_or_noise', 'wrong_number']);
const AGENT_ROLES = new Set(['property_manager', 'real_estate_agent', 'realtor', 'lender', 'builder', 'contractor', 'title_agent']);
const HOUSEHOLD_CALLER_ROLES = new Set(['spouse_partner', 'family_member', 'tenant']);
const AUTO_LINK_PHONE_SQL = "EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(service_preferences->'auto_linked_sms_contacts') = 'array' THEN service_preferences->'auto_linked_sms_contacts' ELSE '[]'::jsonb END) elem WHERE regexp_replace(COALESCE(elem->>'phone_key', elem->>'phone', ''), '[^0-9]', '', 'g') = ANY(?::text[]))";
const EXPLICIT_OWNERSHIP_RE = /\b(?:it(?:'s|\s+is)\s+my\s+(?:own\s+)?(?:propert(?:y|ies)|house|home|duplex|unit|building)|my\s+own\s+(?:propert(?:y|ies)|house|home|duplex)|i\s+own\s+(?:it|the\s+(?:house|home|propert(?:y|ies)|duplex|unit|building)|both\s+(?:units|properties|sides)))\b/i;
const trimStr = (v) => String(v ?? '').trim();
const zip5Of = (v) => (trimStr(v).match(/\d{5}/) || [''])[0];
const cityKeyOf = (v) => trimStr(v).toLowerCase().replace(/[^a-z]/g, '');
const fullPremiseUnitKey = (line1, line2) => premiseUnitKey(line1, line2) || unitLineValueKey(normalizeUnitLine(unitAnywhereOnLine(line1)));
const escapeRegex = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function crmAddressMatchesStrictly(addr, row) {
  if (!statedAddressCorroborates(addr, row)) return false;
  // Several units on file: the unit was already checked against the set, and no stated unit still matches.
  if (combinedUnitsOnFile(row.address_line1, row.address_line2)) return true;
  const onFileUnit = fullPremiseUnitKey(row.address_line1, row.address_line2);
  if (!onFileUnit) return true;
  const statedUnit = fullPremiseUnitKey(addr.street_line_1, addr.street_line_2);
  return Boolean(statedUnit && statedUnit === onFileUnit);
}
function parseJsonObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { const p = JSON.parse(raw); return p && typeof p === 'object' ? p : {}; } catch { return {}; }
}
const autoLinkedContactsOf = (prefs) => (Array.isArray(prefs?.auto_linked_sms_contacts) ? prefs.auto_linked_sms_contacts : []).filter((e) => e && phoneIdentityKey(e.phone_key || e.phone));
function normalizeStatedEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const street1 = trimStr(entry.street_line_1 || entry.address_line1);
  if (!street1 || !/\d+/.test(street1)) return null;
  return { street_line_1: street1, street_line_2: trimStr(entry.street_line_2 || entry.address_line2 || entry.unit) || null, city: trimStr(entry.city) || null, postal_code: trimStr(entry.postal_code || entry.zip) || null };
}
function collectStatedAddresses({ statedAddress = null, extracted = null, additionalProps = [] } = {}) {
  const rawList = [normalizeStatedEntry(statedAddress) || normalizeStatedEntry(extracted), ...(Array.isArray(additionalProps) ? additionalProps : []).map(normalizeStatedEntry)].filter(Boolean);
  const seen = new Set();
  return rawList.filter((a) => {
    const k = [a.street_line_1.toLowerCase(), (a.street_line_2 || '').toLowerCase(), cityKeyOf(a.city), zip5Of(a.postal_code)].join('|');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
function isBareStreetAmbiguousInCrm(addr, matchedRows, truncated = false) {
  if (truncated) return true;
  const cities = new Set(matchedRows.map((r) => cityKeyOf(r.city)).filter(Boolean));
  const zips = new Set(matchedRows.map((r) => zip5Of(r.zip)).filter(Boolean));
  return (!cityKeyOf(addr.city) && cities.size > 1) || (!zip5Of(addr.postal_code) && zips.size > 1);
}
async function queryAddressRows(conn, house) {
  const pattern = `(^|[^0-9])${house}([^0-9]|$)`;
  const lim = MAX_ADDRESS_ROWS + 1;
  const [custRows, propRows] = await Promise.all([
    conn('customers').where('active', true).whereNull('deleted_at').whereRaw('address_line1 ~ ?', [pattern])
      .orderBy('created_at', 'asc').orderBy('id', 'asc').limit(lim)
      .select('id', 'first_name', 'last_name', 'phone', 'secondary_phone', 'email', 'pipeline_stage', 'waveguard_tier', 'monthly_rate', 'autopay_enabled', 'address_line1', 'address_line2', 'city', 'zip', 'service_preferences'),
    conn('customer_properties as cp').join('customers as cu', 'cu.id', 'cp.customer_id')
      .where('cp.active', true).where('cu.active', true).whereNull('cu.deleted_at').whereRaw('cp.address_line1 ~ ?', [pattern])
      .orderBy('cu.created_at', 'asc').orderBy('cu.id', 'asc').limit(lim)
      .select('cu.id', 'cu.first_name', 'cu.last_name', 'cu.phone', 'cu.secondary_phone', 'cu.email', 'cu.pipeline_stage', 'cu.waveguard_tier', 'cu.monthly_rate', 'cu.autopay_enabled', 'cu.service_preferences', 'cp.address_line1', 'cp.address_line2', 'cp.city', 'cp.zip'),
  ]);
  const truncated = custRows.length > MAX_ADDRESS_ROWS || propRows.length > MAX_ADDRESS_ROWS;
  return { rows: [...custRows.slice(0, MAX_ADDRESS_ROWS).map((r) => ({ ...r, _source: 'customers' })), ...propRows.slice(0, MAX_ADDRESS_ROWS).map((r) => ({ ...r, _source: 'customer_properties' }))], truncated };
}
async function loadCandidateRiskSets(conn, customerIds) {
  if (!customerIds.length) return { paymentSet: new Set(), serviceSet: new Set(), recordSet: new Set(), prepaySet: new Set(), invoiceSet: new Set() };
  const [pmRows, svcRows, recRows, prepayRows, invRows] = await Promise.all([
    conn('payment_methods').whereIn('customer_id', customerIds).distinct('customer_id'),
    conn('scheduled_services').whereIn('customer_id', customerIds).whereNot('status', 'cancelled').distinct('customer_id'),
    conn('service_records').whereIn('customer_id', customerIds).where((qb) => qb.where('status', 'completed').orWhereNull('status')).distinct('customer_id'),
    conn('annual_prepay_terms').whereIn('customer_id', customerIds).where('status', 'active').distinct('customer_id'),
    conn('invoices').whereIn('customer_id', customerIds).whereNotIn('status', VOID_INVOICE_STATUSES).distinct('customer_id'),
  ]);
  const toIdSet = (rows) => new Set((rows || []).map((r) => String(r.customer_id)));
  return { paymentSet: toIdSet(pmRows), serviceSet: toIdSet(svcRows), recordSet: toIdSet(recRows), prepaySet: toIdSet(prepayRows), invoiceSet: toIdSet(invRows) };
}
function upsertCandidateEntry(byId, row, addressIndex) {
  const id = String(row.id);
  if (!byId.has(id)) {
    byId.set(id, { id, first_name: row.first_name || '', last_name: row.last_name || '', phone: row.phone || null, secondary_phone: row.secondary_phone || null, email: row.email || null, pipeline_stage: row.pipeline_stage || null, waveguard_tier: row.waveguard_tier || null, monthly_rate: row.monthly_rate ?? null, autopay_enabled: Boolean(row.autopay_enabled), city: row.city || null, zip: row.zip || null, service_preferences: row.service_preferences || null, matchedAddressIndices: new Set(), matchedSources: new Set() });
  }
  const entry = byId.get(id);
  entry.matchedAddressIndices.add(addressIndex);
  entry.matchedSources.add(row._source);
}
function buildEnrichedCandidate(c, risk) {
  const hasCard = c.autopay_enabled || risk.paymentSet.has(c.id);
  const hasMembership = isMembershipCustomerRow(c);
  const hasServiceHistory = risk.serviceSet.has(c.id) || risk.recordSet.has(c.id) || risk.prepaySet.has(c.id);
  const hasInvoiceHistory = risk.invoiceSet.has(c.id);
  return { ...c, matchedAddressCount: c.matchedAddressIndices.size, matchedSources: [...c.matchedSources], hasCard, hasActivePlan: hasMembership || hasServiceHistory, hasBalance: hasInvoiceHistory, isLowStakesProspect: !hasCard && !hasMembership && !hasServiceHistory && !hasInvoiceHistory, isLiveCustomer: CUSTOMER_STAGES.includes(c.pipeline_stage) };
}
async function findCrmAccountsByStatedAddresses(conn, statedAddresses = []) {
  const byId = new Map();
  const ambiguousBareStreetCities = [];
  for (let idx = 0; idx < statedAddresses.length; idx += 1) {
    const addr = statedAddresses[idx];
    const house = (addr.street_line_1.match(/\d+/) || [])[0];
    if (!house) continue;
    const { rows, truncated } = await queryAddressRows(conn, house);
    const matching = rows.filter((r) => crmAddressMatchesStrictly(addr, r));
    if (!matching.length && !truncated) continue;
    if (isBareStreetAmbiguousInCrm(addr, matching, truncated)) { ambiguousBareStreetCities.push({ index: idx, truncated }); continue; }
    for (const row of matching) upsertCandidateEntry(byId, row, idx);
  }
  const ids = [...byId.keys()];
  const risk = await loadCandidateRiskSets(conn, ids);
  return { candidates: ids.map((id) => buildEnrichedCandidate(byId.get(id), risk)), ambiguousBareStreetCities };
}
function classifyCandidateName(callerFirst, callerLast, candidate) {
  const cFirst = normalizeNamePart(candidate.first_name);
  const cLast = normalizeNamePart(candidate.last_name);
  return { firstMatches: Boolean(callerFirst && cFirst && sameFirstName(callerFirst, cFirst)), lastMatches: Boolean(callerLast && cLast && callerLast === cLast), lastConflicts: Boolean(callerLast && cLast && callerLast !== cLast) };
}

function scrubAddressAndAgentSpeech(rawText, statedAddresses = []) {
  let scrubbed = splitTurns(rawText).caller;
  for (const addr of (Array.isArray(statedAddresses) ? statedAddresses : [])) {
    for (const part of [addr?.street_line_1, addr?.city]) {
      const clean = trimStr(part);
      if (clean.length >= 3) scrubbed = scrubbed.replace(new RegExp(escapeRegex(clean), 'gi'), ' ');
    }
  }
  return scrubbed;
}
function textNamesHolder(callerText, target) {
  const text = trimStr(callerText);
  if (!text) return false;
  const firstRaw = trimStr(target.first_name);
  const lastRaw = trimStr(target.last_name);
  if (firstRaw.length >= 2 && lastRaw.length >= 2 && new RegExp(`\\b${escapeRegex(firstRaw)}\\s+${escapeRegex(lastRaw)}\\b`, 'i').test(text)) return true;
  if (firstRaw.length < 3) return false;
  const adjacentCue = `(?:my\\s+(?:husband|wife|spouse|partner|mom|mother|dad|father|parent|son|daughter|brother|sister|landlord|owner)(?:\\s+is)?|calling\\s+for|account(?:\\s+is)?\\s+under(?:\\s+the\\s+name)?|under\\s+the\\s+name)\\s+(?:mr\\.?\\s+|mrs\\.?\\s+|ms\\.?\\s+)?${escapeRegex(firstRaw)}\\b`;
  return new RegExp(`\\b${adjacentCue}`, 'i').test(text);
}
function corroboratesAccountHolder({ callerLast, callerText, target }) {
  const text = trimStr(callerText);
  if (!text) return false;
  const tLast = normalizeNamePart(target.last_name);
  const lastRaw = trimStr(target.last_name);
  if (callerLast && tLast && callerLast === tLast && lastRaw.length >= 2 && new RegExp(`\\b${escapeRegex(lastRaw)}\\b`, 'i').test(text)) return true;
  return textNamesHolder(text, target);
}
const EARLY_VETOES = [['isOutbound', 'outbound'], ['isVoicemail', 'voicemail'], ['aniCannotText', 'ani_cannot_text'], ['missingV2', 'missing_v2_extraction'], ['callerIdDisclaimed', 'caller_id_disclaimed']];
function precheckSkipReason(p) {
  const early = EARLY_VETOES.find(([k]) => p[k]);
  if (early) return early[1];
  if (!p.callerPhone || isImpossibleNanpPhone(p.callerPhone)) return 'invalid_phone';
  if (p.phoneOwnedElsewhere) return 'phone_owned_elsewhere';
  if (p.isSpam || SKIPPED_CALL_NATURES.has(p.callNature)) return 'non_customer_nature';
  if (p.buyerOrMoveIn) return 'buyer_or_move_in_language';
  return null;
}
function decideNameMatchedTier({ callerFirst, callerLast, callerRole, nameMatched, fullNameMatched }) {
  const slotRole = callerRole === 'tenant' ? 'tenant' : 'other';
  if (callerFirst && callerLast) {
    if (fullNameMatched.length === 1 && nameMatched.length === 1) return { action: 'link', tier: 'strong_full_name', customer: fullNameMatched[0], slotRole };
    if (fullNameMatched.length > 1) return { action: 'skip', reason: 'ambiguous_full_name_match' };
    if (nameMatched.length === 1 && !normalizeNamePart(nameMatched[0].last_name)) {
      return nameMatched[0].isLowStakesProspect
        ? { action: 'link', tier: 'low_stakes_prospect', customer: nameMatched[0], slotRole }
        : { action: 'skip', reason: 'first_name_only_high_stakes_target' };
    }
    return { action: 'skip', reason: 'no_full_name_match' };
  }
  if (nameMatched.length > 1) return { action: 'skip', reason: 'ambiguous_first_name_match' };
  const target = nameMatched[0];
  if (!target.isLowStakesProspect) return { action: 'skip', reason: 'first_name_only_high_stakes_target' };
  return { action: 'link', tier: 'low_stakes_prospect', customer: target, slotRole };
}
function selectTierVerdict({ candidates, classified, callerFirst, callerLast, callerRole, isAgentRole, v2Extraction, callerText }) {
  const nameMatched = classified.filter((x) => x.firstMatches && !x.lastConflicts).map((x) => x.c);
  const fullNameMatched = classified.filter((x) => x.firstMatches && x.lastMatches).map((x) => x.c);
  if (isAgentRole && !(EXPLICIT_OWNERSHIP_RE.test(callerText) && nameMatched.length === 1)) return { action: 'skip', reason: 'agent_role_blocked' };
  if (nameMatched.length > 0) return decideNameMatchedTier({ callerFirst, callerLast, callerRole, nameMatched, fullNameMatched });
  if (!isAgentRole && candidates.length === 1 && HOUSEHOLD_CALLER_ROLES.has(callerRole) && candidates[0].isLiveCustomer) {
    const target = candidates[0];
    return corroboratesAccountHolder({ callerFirst, callerLast, v2Extraction, callerText, target })
      ? { action: 'link', tier: 'household_contact', customer: target, slotRole: callerRole }
      : { action: 'skip', reason: 'household_holder_uncorroborated' };
  }
  return { action: 'skip', reason: classified.some((x) => x.lastConflicts) ? 'different_last_name' : 'no_eligible_tier' };
}
const DEFAULT_DECIDE_PARAMS = { candidates: [], ambiguousBareStreetCities: [], statedAddresses: [], caller: {}, v2Extraction: null, transcript: '', callSummary: '', callerPhone: null, phoneOwnedElsewhere: false, alreadyHeldCustomerId: null, isOutbound: false, isVoicemail: false, aniCannotText: false, isSpam: false };
function buildLinkedDecision(verdict, alreadyHeldCustomerId) {
  const targetId = String(verdict.customer.id);
  if (alreadyHeldCustomerId && String(alreadyHeldCustomerId) !== targetId) return { action: 'skip', reason: 'phone_owned_elsewhere' };
  return { action: 'link', customerId: targetId, tier: verdict.tier, slotRole: verdict.slotRole, matchedAddressCount: verdict.customer.matchedAddressCount || 1, alreadyHeldOnTarget: Boolean(alreadyHeldCustomerId && String(alreadyHeldCustomerId) === targetId) };
}
function decideCrmAddressLink(rawParams) {
  const params = Object.assign({}, DEFAULT_DECIDE_PARAMS, rawParams);
  const hasV2 = Boolean(params.v2Extraction && typeof params.v2Extraction === 'object');
  const callNature = trimStr(params.v2Extraction?.call_nature).toLowerCase();
  const callerRole = trimStr(params.v2Extraction?.caller?.relationship_to_property).toLowerCase();
  const buyerOrMoveIn = buyerOrMoveInVeto({ transcript: params.transcript, callSummary: params.callSummary, callerRole });
  const callerText = scrubAddressAndAgentSpeech(params.transcript, params.statedAddresses);
  const skip = precheckSkipReason({ isOutbound: Boolean(params.isOutbound), isVoicemail: Boolean(params.isVoicemail), aniCannotText: Boolean(params.aniCannotText), missingV2: !hasV2, callerIdDisclaimed: params.v2Extraction?.caller?.caller_id_disclaimed === true, isSpam: Boolean(params.isSpam || params.v2Extraction?.is_spam === true), callerPhone: params.callerPhone, phoneOwnedElsewhere: Boolean(params.phoneOwnedElsewhere), callNature, buyerOrMoveIn });
  if (skip) return { action: 'skip', reason: skip };
  if (params.ambiguousBareStreetCities.length) return { action: 'skip', reason: 'ambiguous_crm_city' };
  if (!params.candidates.length) return { action: 'skip', reason: 'no_crm_address_match' };
  const callerFirst = normalizeNamePart(params.caller.first_name);
  const callerLast = normalizeNamePart(params.caller.last_name);
  const classified = params.candidates.map((c) => ({ c, ...classifyCandidateName(callerFirst, callerLast, c) }));
  const verdict = selectTierVerdict({ candidates: params.candidates, classified, callerFirst, callerLast, callerRole, isAgentRole: AGENT_ROLES.has(callerRole), v2Extraction: params.v2Extraction, callerText });
  return verdict.action === 'link' ? buildLinkedDecision(verdict, params.alreadyHeldCustomerId) : verdict;
}
function hasPendingCrmAddressContactOnly(row, canonKey) {
  if (!row || !canonKey || KNOWN_CALLER_PHONE_COLS.some((c) => phoneIdentityKey(row[c]) === canonKey)) return false;
  return autoLinkedContactsOf(parseJsonObject(row.service_preferences)).some((e) => e.source === AUTO_LINK_SOURCE && phoneIdentityKey(e.phone_key || e.phone) === canonKey);
}
const rowOwnsCanonKey = (row, canonKey) => KNOWN_CALLER_PHONE_COLS.some((c) => phoneIdentityKey(row[c]) === canonKey) || autoLinkedContactsOf(parseJsonObject(row.service_preferences)).some((e) => phoneIdentityKey(e.phone_key || e.phone) === canonKey);
// Every live customer (up to five) who has this number in any way, one still waiting to be confirmed included.
async function phoneOwners(conn, phone) {
  const canonKey = phoneIdentityKey(phone);
  const forms = phoneMatchDigits(phone);
  if (!canonKey || !forms.length) return [];
  const colFrag = KNOWN_CALLER_PHONE_COLS.map((c) => `regexp_replace(COALESCE(${c}, ''), '[^0-9]', '', 'g') = ANY(?::text[])`).join(' OR ');
  const rows = await conn('customers').whereNull('deleted_at').whereRaw(`(${colFrag} OR ${AUTO_LINK_PHONE_SQL})`, [...KNOWN_CALLER_PHONE_COLS.map(() => forms), forms]).select('id', 'service_preferences', ...KNOWN_CALLER_PHONE_COLS).limit(5);
  return (rows || []).filter((r) => rowOwnsCanonKey(r, canonKey));
}
async function inspectExistingPhoneOwnership(conn, callerAni) {
  const canonKey = phoneIdentityKey(callerAni);
  const owners = await phoneOwners(conn, callerAni);
  if (!owners.length) return { phoneOwnedElsewhere: false, alreadyHeldCustomerId: null };
  if (owners.length === 1 && hasPendingCrmAddressContactOnly(owners[0], canonKey)) return { phoneOwnedElsewhere: false, alreadyHeldCustomerId: String(owners[0].id) };
  return { phoneOwnedElsewhere: true, alreadyHeldCustomerId: null };
}
// What this customer's record says of a number: 'confirmed', 'waiting' (linked, nobody confirmed it) or 'none'.
async function numberStateOn(conn, customerId, phone) {
  const row = customerId && await conn('customers').where({ id: customerId }).whereNull('deleted_at').first('service_preferences', ...KNOWN_CALLER_PHONE_COLS);
  if (!row || !rowOwnsCanonKey(row, phoneIdentityKey(phone))) return 'none';
  const { sql, bindings } = voiceKnownCallerPhoneClause(phone);
  return (await conn('customers').where({ id: customerId }).whereRaw(sql, bindings).first('id')) ? 'confirmed' : 'waiting';
}
const isCallLinkedByCrmAddressMeta = (call, customerId) => Boolean(call && customerId && parseJsonObject(call.metadata).crm_address_link?.linked === true && !parseJsonObject(call.metadata).customer_link_override);
const isCallLinkedByCrmAddress = (call, customerId, linkedThisPass = false) => Boolean(linkedThisPass || isCallLinkedByCrmAddressMeta(call, customerId));
const verifiedCustomerIdForCall = (call, customerId, linkedThisPass = false) => (isCallLinkedByCrmAddress(call, customerId, linkedThisPass) ? null : customerId);
const effectiveLinkedCustomerId = (res, current) => (res?.linked ? res.customerId : current);
const shouldCheckFamilyCard = (buyerPromotedAsCustomer, crmAddrLink) => !buyerPromotedAsCustomer && !crmAddrLink?.linked;
// `bookingAllowed` (GATE_CALL_NEW_NUMBER_BOOKING) lets a strong link book, and nothing else: every other output stays held.
function resolveBookingGateForPending(pending, { v2SmsBlocked, v2EmailBlocked, genericBookingUnbookable, inboundCanCreate, outboundCanCreate, isOutbound, serviceResolution }, bookingAllowed = false) {
  const held = pending && !bookingAllowed;
  const fallbackReason = isOutbound ? 'outbound_call' : (genericBookingUnbookable ? 'generic_service_fallback_unavailable' : serviceResolution.reason);
  return { v2SmsBlocked: pending || v2SmsBlocked, v2EmailBlocked: pending || v2EmailBlocked, canCreate: !genericBookingUnbookable && !held && (inboundCanCreate || outboundCanCreate), mayPickFlexTime: !genericBookingUnbookable && !pending && (inboundCanCreate || outboundCanCreate), skippedReason: held ? 'pending_crm_address_link' : fallbackReason };
}
// `secondPhone`: a link by a staff-saved second phone (call-second-phone.js) is held the same way.
function resolvePendingCrmLinkState({ call, customerId, linkedThisPass = false, secondPhone = {}, callerPhoneUnverified = false, callSecondaryContacts = [], bookingAllowed = false }) {
  const pending = secondPhone.held || isCallLinkedByCrmAddress(call, customerId, linkedThisPass);
  const mayBook = secondPhone.mayBook || bookingAllowed;
  return { pending, secondPhone, verifiedCustomerId: pending ? null : customerId, callerPhoneUnverified: pending ? true : Boolean(callerPhoneUnverified), callSecondaryContacts: pending ? [] : callSecondaryContacts, verifiedOnly: (fn) => (pending ? null : fn()), verifiedProcToken: (token) => (pending ? null : token), applyCommsHold: (sms, email) => (pending ? { v2SmsBlocked: true, v2EmailBlocked: true } : { v2SmsBlocked: sms, v2EmailBlocked: email }), resolveBookingGate: (args) => resolveBookingGateForPending(pending, args, mayBook), shouldFileSkippedBookingCard: () => pending, mayMoveVisit: (makeup) => !pending && makeup.action === 'apply' };
}
function buildPendingCallContactPrefs(rawPrefs, { e164, key, extracted, decision, callId }) {
  const prefs = { ...parseJsonObject(rawPrefs) };
  const existing = autoLinkedContactsOf(prefs);
  const heldIdx = existing.findIndex((e) => phoneIdentityKey(e.phone_key || e.phone) === key);
  if (heldIdx >= 0) {
    if (decision.slotRole === 'tenant' && existing[heldIdx].role !== 'tenant') {
      prefs.auto_linked_sms_contacts = existing.map((e, i) => (i === heldIdx ? { ...e, role: 'tenant' } : e));
      return { status: 'upgraded_tenant_role', prefs };
    }
    return { status: 'already_held_on_target', prefs: null };
  }
  if (existing.length >= MAX_AUTO_LINKED_CONTACTS) return { status: 'slots_full', prefs: null };
  const name = [extracted.first_name, extracted.last_name].map(trimStr).filter(Boolean).join(' ').slice(0, 100) || 'Household Contact';
  prefs.auto_linked_sms_contacts = [...existing, { phone: e164, phone_key: key, name, role: decision.slotRole, at: new Date().toISOString(), source: AUTO_LINK_SOURCE, call_log_id: callId || null, match_basis: decision.tier }];
  return { status: 'written', prefs };
}
async function lockAndVerifyCallInTrx(trx, call, procToken, targetId) {
  if (!call?.id) return { ok: true, row: call };
  const row = await trx('call_log').where({ id: call.id }).forUpdate().first('id', 'processing_token', 'customer_id', 'metadata');
  if (!row || parseJsonObject(row.metadata).customer_link_override) return { ok: false, claimLost: true, reason: 'claim_lost' };
  if (procToken && String(row.processing_token || '') !== String(procToken)) return { ok: false, claimLost: true, reason: 'claim_lost' };
  if (row.customer_id && String(row.customer_id) !== String(targetId)) return { ok: false, claimLost: true, reason: 'claim_lost' };
  if (await operatorClosedCard(trx, call.id)) return { ok: false, claimLost: false, reason: 'operator_closed_card' };
  return { ok: true, row };
}
// Locks the call's row: is it still linked to this customer by the match, with no override? claimLost: a newer pass owns it.
async function lockCallStillLinked(trx, { call, procToken }, customerId) {
  const { ok, row } = await lockAndVerifyCallInTrx(trx, call, procToken, customerId);
  if (ok) return { linked: String(row.customer_id) === String(customerId) && isCallLinkedByCrmAddressMeta(row, customerId) };
  return { linked: false, claimLost: !await trx('call_log').where({ id: call.id, processing_token: procToken }).first('id') };
}
async function evaluateDecision(conn, ctx) {
  const { phoneOwnedElsewhere, alreadyHeldCustomerId } = await inspectExistingPhoneOwnership(conn, ctx.normalizedAni);
  const { candidates, ambiguousBareStreetCities } = await findCrmAccountsByStatedAddresses(conn, ctx.statedAddresses);
  const decision = decideCrmAddressLink({ candidates, ambiguousBareStreetCities, statedAddresses: ctx.statedAddresses, caller: { first_name: ctx.extracted.first_name, last_name: ctx.extracted.last_name }, v2Extraction: ctx.v2CanonicalExtraction, transcript: ctx.transcription, callSummary: ctx.extracted.call_summary || '', callerPhone: ctx.normalizedAni, phoneOwnedElsewhere, alreadyHeldCustomerId, isOutbound: ctx.isOutbound, isVoicemail: Boolean(ctx.extracted.is_voicemail), aniCannotText: Boolean(ctx.callAniCannotText), isSpam: Boolean(ctx.extracted.is_spam) });
  return { decision, candidateCount: candidates.length };
}
async function persistLinkAndAuditInTrx(trx, { call, lockRow, cust, decision, extracted, normalizedAni }) {
  const { status: slotStatus, prefs } = buildPendingCallContactPrefs(cust.service_preferences, { e164: normalizedAni, key: phoneIdentityKey(normalizedAni), extracted, decision, callId: call.id });
  if (slotStatus === 'slots_full') return { linked: false, mode: 'true', reason: 'slots_full' };
  if (prefs) await trx('customers').where({ id: cust.id }).update({ service_preferences: JSON.stringify(prefs), updated_at: trx.fn.now() });
  if (call?.id && !isCallLinkedByCrmAddressMeta(lockRow, decision.customerId)) {
    const stamp = { linked: true, customer_id: decision.customerId, tier: decision.tier, slot_role: decision.slotRole, slot_status: slotStatus, at: new Date().toISOString() };
    await trx('call_log').where({ id: call.id }).update({ customer_id: decision.customerId, metadata: trx.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{crm_address_link}', ?::jsonb, true)", [JSON.stringify(stamp)]), updated_at: new Date() });
    await recordAuditEvent({ actor_type: 'system', action: AUDIT_ACTION, resource_type: 'customer', resource_id: decision.customerId, metadata: { call_log_id: call.id, tier: decision.tier, slot_role: decision.slotRole, slot_status: slotStatus, matched_address_count: decision.matchedAddressCount }, trx });
  }
  logger.info(`[call-crm-addr-link] linked call=${call.id || 'unknown'} customer=${decision.customerId} tier=${decision.tier} role=${decision.slotRole} slot=${slotStatus}`);
  return { linked: true, mode: 'true', customerId: decision.customerId, tier: decision.tier, slotRole: decision.slotRole, slotStatus };
}
async function commitLiveLinkInTrx(trx, ctx, decision) {
  await lockSmsPhone(trx, ctx.normalizedAni);
  const lock = await lockAndVerifyCallInTrx(trx, ctx.call, ctx.procToken, decision.customerId);
  if (!lock.ok) return { linked: false, mode: 'true', ...(lock.claimLost ? { claimLost: true } : {}), reason: lock.reason };
  const cust = await trx('customers').where({ id: decision.customerId, active: true }).whereNull('deleted_at').forUpdate().first('id', 'service_preferences');
  if (!cust) return { linked: false, mode: 'true', reason: 'customer_not_found' };
  const { decision: recheck } = await evaluateDecision(trx, ctx);
  if (recheck.action !== 'link' || recheck.customerId !== decision.customerId || recheck.tier !== decision.tier) {
    return { linked: false, mode: 'true', reason: recheck.action === 'skip' ? recheck.reason : 'revalidation_failed' };
  }
  return persistLinkAndAuditInTrx(trx, { call: ctx.call, lockRow: lock.row, cust, decision: recheck, extracted: ctx.extracted, normalizedAni: ctx.normalizedAni });
}
const DEFAULT_RUN_OPTS = { conn: db, call: {}, procToken: null, extracted: {}, v2CanonicalExtraction: null, statedAddress: null, additionalProps: [], transcription: '', callerAni: null, customerId: null, buyerPromotedAsCustomer: false, explicitUnlink: false, customerLinkOverride: null, isOutbound: false, callAniCannotText: false };
async function runCallCrmAddressLink(rawOpts) {
  const mode = featureGates.callCrmAddressLinkMode();
  if (mode === 'off') return { linked: false, mode, reason: 'gate_off' };
  const opts = Object.assign({}, DEFAULT_RUN_OPTS, rawOpts);
  if (opts.customerId || opts.buyerPromotedAsCustomer || opts.explicitUnlink || opts.customerLinkOverride) return { linked: false, mode, reason: 'already_linked_or_override' };
  const normalizedAni = opts.callerAni ? (toE164(opts.callerAni) || opts.callerAni) : null;
  const statedAddresses = collectStatedAddresses({ statedAddress: opts.statedAddress, extracted: opts.extracted, additionalProps: opts.additionalProps });
  if (!statedAddresses.length) return { linked: false, mode, reason: 'no_stated_address' };
  try { return await executeCallCrmAddressLink({ ...opts, normalizedAni, statedAddresses, mode }); } catch (err) {
    logger.warn(`[call-crm-addr-link] lookup/write failed for call=${opts.call.id || 'unknown'}: ${err.code || err.name || 'db_error'}`);
    return { linked: false, mode, reason: 'lookup_error' };
  }
}
// What the matcher says about this call now, writing nothing. `address` is judged in place of the ones the caller stated.
async function currentCrmLinkDecision(conn, rawOpts, address = null) {
  const opts = { ...DEFAULT_RUN_OPTS, ...rawOpts };
  const statedAddresses = collectStatedAddresses(address ? { statedAddress: address } : opts);
  if (!statedAddresses.length || opts.customerLinkOverride || await operatorClosedCard(conn, opts.call.id)) return { action: 'skip', reason: 'not_eligible' };
  return (await evaluateDecision(conn, { ...opts, normalizedAni: toE164(opts.callerAni) || opts.callerAni, statedAddresses })).decision;
}
async function executeCallCrmAddressLink(ctx) {
  if (ctx.call?.id && await operatorClosedCard(ctx.conn, ctx.call.id)) return { linked: false, mode: ctx.mode, reason: 'operator_closed_card' };
  const { decision, candidateCount } = await evaluateDecision(ctx.conn, ctx);
  if (decision.action !== 'link') {
    if (ctx.mode === 'shadow') logger.info(`[call-crm-addr-link] shadow skip call=${ctx.call.id || 'unknown'} reason=${decision.reason} candidates=${candidateCount}`);
    return { linked: false, mode: ctx.mode, reason: decision.reason };
  }
  if (ctx.mode === 'shadow') {
    logger.info(`[call-crm-addr-link] shadow match call=${ctx.call.id || 'unknown'} customer=${decision.customerId} tier=${decision.tier} role=${decision.slotRole} addresses=${decision.matchedAddressCount}`);
    return { linked: false, mode: 'shadow', wouldLink: true, customerId: decision.customerId, tier: decision.tier, slotRole: decision.slotRole };
  }
  return ctx.conn.transaction((trx) => commitLiveLinkInTrx(trx, ctx, decision));
}

module.exports = {
  AGENT_ROLES, AUTO_LINK_SOURCE, AUDIT_ACTION, MAX_AUTO_LINKED_CONTACTS, collectStatedAddresses, findCrmAccountsByStatedAddresses, decideCrmAddressLink, runCallCrmAddressLink, currentCrmLinkDecision, lockCallStillLinked, phoneOwners, numberStateOn, isCallLinkedByCrmAddressMeta, isCallLinkedByCrmAddress, inspectExistingPhoneOwnership, verifiedCustomerIdForCall, effectiveLinkedCustomerId, shouldCheckFamilyCard, resolvePendingCrmLinkState,
  _test: { EXPLICIT_OWNERSHIP_RE, AGENT_ROLES, HOUSEHOLD_CALLER_ROLES, corroboratesAccountHolder, isBareStreetAmbiguousInCrm, hasPendingCrmAddressContactOnly, scrubAddressAndAgentSpeech, buildPendingCallContactPrefs },
};
