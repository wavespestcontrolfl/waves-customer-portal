// Buyer-as-Customer & Realtor/Lender/Buyer Rodent Inspection helpers
// (owner ruling 2026-12-14 "build direct", dark behind GATE_CALL_REALTOR_BUYER_BOOKING).

const { toE164, isLikelyE164, isValidNanpNumber, isImpossibleNanpPhone } = require('../utils/phone');
const { EMAIL_RE } = require('./newsletter-subscribers');
const { mapSecondaryContactToLegacy, mapSecondaryContactsToLegacy, canonicalV2Secondary } = require('../utils/extraction-compat');

const REALTOR_LENDER_ROLES = new Set(['real_estate_agent', 'lender']);
const INSPECTION_ARRANGER_ROLES = new Set(['real_estate_agent', 'lender', 'home_buyer']);
const TRANSACTION_EXCLUDED_PROFILE_ROLES = new Set(['home_seller', 'listing_agent', 'real_estate_agent', 'realtor']);
const UNRESOLVED_SLOT_ROLES = new Set(['', 'unknown', 'other']);
const EXCLUDED_ACCESS_NOTE_PREFIX = 'On-site access contact (not saved on customer profile):';
const TERMINAL_BOOKING_STATUSES = new Set(['cancelled', 'completed', 'skipped', 'rescheduled']);
const RODENT_INSPECTION_NAME_RE = /^(?:rodent|rat|mouse|mice) inspection(?: service| report)?$/;
const CALLER_REALTOR_OPTIN_SOURCE = 'call_realtor_caller';
const BUYER_PROPERTY_CONFLICT_FLAG = 'buyer_property_owner_conflict';
const INACTIVE_PIPELINE_STAGES = ['lost', 'churned', 'past_customer', 'dormant'];

const trimOrNull = (v) => String(v || '').trim() || null;
const normEmail = (v) => String(v || '').trim().toLowerCase();
const normName = (v) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
const phoneKey10 = (v) => { const d = last10(v); return d.length === 10 ? d : ''; };

function callRealtorBuyerBookingActive() {
  return require('../config/feature-gates').callRealtorBuyerBookingLive() === true;
}

const normalizeRodentServiceName = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function isRodentInspectionRequest(serviceRequest) {
  if (serviceRequest?.service_intent !== 'inspection_only') return false;
  const specific = trimOrNull(serviceRequest?.specific_service_name);
  return Boolean(specific && RODENT_INSPECTION_NAME_RE.test(normalizeRodentServiceName(specific)));
}

function samePersonName(aFirst, aLast, bFirst, bLast) {
  const [af, al, bf, bl] = [normName(aFirst), normName(aLast), normName(bFirst), normName(bLast)];
  if (!(af || al) || !(bf || bl)) return false;
  if (af && bf && af !== bf) return false;
  if (al && bl && al !== bl) return false;
  return Boolean((af && bf) || (al && bl));
}

function distinctPersonName(aFirst, aLast, bFirst, bLast) {
  const [af, al, bf, bl] = [normName(aFirst), normName(aLast), normName(bFirst), normName(bLast)];
  if (!(af || al) || !(bf || bl)) return false;
  if (af && bf && af !== bf) return true;
  return Boolean(al && bl && al !== bl);
}

function contactsConflictOnIdentity(a, b) {
  const [ap, bp] = [phoneKey10(a.phone), phoneKey10(b.phone)];
  const [ae, be] = [normEmail(a.email), normEmail(b.email)];
  if (ap && bp && ap !== bp) return true;
  if (ae && be && ae !== be) return true;
  return distinctPersonName(a.first_name, a.last_name, b.first_name, b.last_name);
}

function sharesContactAnchor(a, b) {
  const [ap, bp] = [phoneKey10(a.phone), phoneKey10(b.phone)];
  if (ap && bp && ap === bp) return true;
  const [ae, be] = [normEmail(a.email), normEmail(b.email)];
  if (ae && be && ae === be) return true;
  const [af, al, bf, bl] = [normName(a.first_name), normName(a.last_name), normName(b.first_name), normName(b.last_name)];
  return Boolean(af && al && af === bf && al === bl);
}

function isBuyerOrBillingEntry(c) {
  return c?.is_billing_party === true || String(c?.role || '').trim().toLowerCase() === 'home_buyer';
}

function hasBuyerIdentityConflict(raw) {
  for (let i = 0; i < raw.length; i += 1) {
    for (let j = i + 1; j < raw.length; j += 1) {
      if ((isBuyerOrBillingEntry(raw[i]) || isBuyerOrBillingEntry(raw[j]))
        && sharesContactAnchor(raw[i], raw[j]) && contactsConflictOnIdentity(raw[i], raw[j])) return true;
    }
  }
  return false;
}

function mergeContactCopy(a, b) {
  return {
    ...a,
    first_name: a.first_name || b.first_name || null,
    last_name: a.last_name || b.last_name || null,
    phone: a.phone || b.phone || null,
    email: a.email || b.email || null,
    role: (a.role && a.role !== 'unknown' ? a.role : b.role) || a.role || null,
    is_billing_party: Boolean(a.is_billing_party || b.is_billing_party),
    wants_notifications: Boolean(a.wants_notifications || b.wants_notifications),
  };
}

function collectNormalizedContacts({ extraction, secondaryContacts, call, withoutAnsweringStaffName }) {
  const hasResolved = Array.isArray(secondaryContacts);
  const raw = hasResolved ? secondaryContacts.filter((c) => c && typeof c === 'object') : [];
  if (!hasResolved && extraction) {
    const mapped = [mapSecondaryContactToLegacy(extraction.secondary_contact), ...mapSecondaryContactsToLegacy(extraction.secondary_contacts)].filter(Boolean);
    raw.push(...(typeof withoutAnsweringStaffName === 'function' ? withoutAnsweringStaffName(mapped, call || {}) : mapped));
  }
  if (hasBuyerIdentityConflict(raw)) return { contacts: [], identityConflict: true };
  const byKey = new Map();
  for (const c of raw) {
    const key = phoneKey10(c.phone) || normEmail(c.email) || `${normName(c.first_name)}|${normName(c.last_name)}`;
    if (!key || key === '|') continue;
    const prev = byKey.get(key);
    byKey.set(key, prev ? mergeContactCopy(prev, c) : { ...c });
  }
  return { contacts: [...byKey.values()], identityConflict: false };
}

function verifiedCallLegPhone(call) {
  if (!call) return null;
  const isOutbound = String(call.direction || '').toLowerCase() === 'outbound';
  return isOutbound ? (call.to_phone || null) : (call.from_phone || null);
}

function verifiedCallLegPhoneKey(call) {
  return phoneKey10(verifiedCallLegPhone(call));
}

function buildCallerPhoneSet(opts) {
  const v2Caller = opts.extraction?.caller || {};
  const list = [
    opts.callerPhone, opts.callerAni, verifiedCallLegPhone(opts.call),
    ...(Array.isArray(opts.callerPhones) ? opts.callerPhones : []),
    v2Caller.phone_e164, v2Caller.phone_raw_spoken,
  ];
  return new Set(list.map(phoneKey10).filter(Boolean));
}

function parseDistinctBuyerPhone(rawPhone, callerPhones) {
  const raw = trimOrNull(rawPhone);
  if (!raw || !isValidNanpNumber(raw)) return null;
  const phoneE164 = toE164(raw);
  const phoneKey = phoneKey10(phoneE164 || raw);
  if (!phoneE164 || !isLikelyE164(phoneE164) || isImpossibleNanpPhone(phoneE164) || !phoneKey) return null;
  if (callerPhones.has(phoneKey)) return null;
  return { phoneE164, phoneKey };
}

function parseDistinctBuyerEmail(candEmail, opts) {
  const email = normEmail(candEmail);
  if (!EMAIL_RE.test(email)) return null;
  const callerEmail = normEmail(opts.extraction?.caller?.email);
  return callerEmail && callerEmail === email ? null : email;
}

function validatePayingBuyerCandidate(cand, opts) {
  if (String(cand.role || '').trim().toLowerCase() !== 'home_buyer') return null;
  const firstName = trimOrNull(cand.first_name);
  const lastName = trimOrNull(cand.last_name);
  if (!firstName || !lastName) return null;
  const parsedPhone = parseDistinctBuyerPhone(cand.phone, buildCallerPhoneSet(opts));
  if (!parsedPhone) return null;
  const email = parseDistinctBuyerEmail(cand.email, opts);
  if (!email) return null;
  const v2Caller = opts.extraction?.caller || {};
  if (samePersonName(firstName, lastName, v2Caller.first_name || opts.callerFirstName, v2Caller.last_name || opts.callerLastName)) return null;
  return { buyer: cand, firstName, lastName, phoneE164: parsedPhone.phoneE164, phoneKey: parsedPhone.phoneKey, email };
}

function selectSinglePayingBuyerCandidate(opts) {
  const input = opts || {};
  const rel = String(input.extraction?.caller?.relationship_to_property || input.callerRelationship || '').trim().toLowerCase();
  if (!REALTOR_LENDER_ROLES.has(rel)) return null;
  const collected = collectNormalizedContacts(input);
  if (collected.identityConflict) return null;
  const billingParties = collected.contacts.filter((c) => c.is_billing_party === true);
  if (billingParties.length !== 1) return null;
  return validatePayingBuyerCandidate(billingParties[0], input);
}

const isConfirmedScheduling = (extraction) => extraction?.scheduling?.status === 'confirmed' && Boolean(extraction?.scheduling?.confirmed_start_at);

function isAuthorizedRodentInspectionArrangerBooking(extraction, opts) {
  if (opts?.realtorBuyerBooking !== true) return false;
  const rel = String(extraction?.caller?.relationship_to_property || '').trim().toLowerCase();
  if (!INSPECTION_ARRANGER_ROLES.has(rel)) return false;
  if (!isRodentInspectionRequest(extraction?.service_request) || !isConfirmedScheduling(extraction)) return false;
  if (rel === 'home_buyer') return true;
  const callerPhone = opts.contactPhone || opts.callerAni || extraction?.caller?.phone_e164;
  return Boolean(selectSinglePayingBuyerCandidate({
    extraction, secondaryContacts: opts.secondaryContacts, callerPhone, callerPhones: opts.callerPhones,
    call: opts.call, withoutAnsweringStaffName: opts.withoutAnsweringStaffName,
  }));
}

function extractLeadingHouseNumber(street) {
  const raw = trimOrNull(street);
  if (!raw) return null;
  const { splitUnitFirstLine } = require('../utils/address-normalizer');
  const unitFirst = splitUnitFirstLine(raw);
  const m = String(unitFirst ? unitFirst.rest : raw).trim().match(/\d+/);
  return m ? m[0] : null;
}

function buildStatedAddress(address, street) {
  return {
    street_line_1: street, street_line_2: address?.address_line2 || address?.street_line_2 || null,
    city: address?.city || null, postal_code: address?.zip || address?.postal_code || null,
  };
}

async function queryActiveOwnerCandidates(db, houseRe) {
  const customers = await db('customers')
    .where('active', true).whereNull('deleted_at')
    .where(function filterActiveStage() { this.whereNull('pipeline_stage').orWhereNotIn('pipeline_stage', INACTIVE_PIPELINE_STAGES); })
    .whereRaw('address_line1 ~ ?', [houseRe]).limit(500)
    .select('id', 'first_name', 'last_name', 'phone', 'address_line1', 'address_line2', 'city', 'zip');
  if ((customers || []).length >= 500) return { truncated: true, rows: [] };
  const props = await db('customer_properties as cp')
    .join('customers as c', 'c.id', 'cp.customer_id')
    .where('cp.active', true).where('c.active', true).whereNull('c.deleted_at')
    .where(function filterActivePropStage() { this.whereNull('c.pipeline_stage').orWhereNotIn('c.pipeline_stage', INACTIVE_PIPELINE_STAGES); })
    .whereRaw('cp.address_line1 ~ ?', [houseRe]).limit(500)
    .select('c.id', 'cp.address_line1', 'cp.address_line2', 'cp.city', 'cp.zip');
  if ((props || []).length >= 500) return { truncated: true, rows: [] };
  return { truncated: false, rows: [...(customers || []), ...(props || [])] };
}

async function findConflictingPropertyOwner(db, params) {
  const buyerCustomerId = params?.buyerCustomerId || null;
  const address = params?.address || null;
  const street = trimOrNull(address?.address_line1 || address?.street_line_1);
  const houseNum = extractLeadingHouseNumber(street);
  if (!street || !houseNum) return { conflict: true, conflictCustomerIds: [], reason: 'missing_property_address' };
  const { statedAddressCorroborates } = require('./call-family-name-link');
  const { truncated, rows } = await queryActiveOwnerCandidates(db, `(^|[^0-9])${houseNum}([^0-9]|$)`);
  if (truncated) return { conflict: true, conflictCustomerIds: [], reason: 'owner_lookup_truncated' };
  const stated = buildStatedAddress(address, street);
  const conflictIds = [...new Set(
    rows.filter((c) => (!buyerCustomerId || String(c.id) !== String(buyerCustomerId)) && statedAddressCorroborates(stated, c))
      .map((c) => c.id),
  )];
  return { conflict: conflictIds.length > 0, conflictCustomerIds: conflictIds };
}

function resolveDistinctCallerEmail(extracted, v2Caller, buyerEmail) {
  const raw = normEmail(extracted?.email || v2Caller?.email);
  return raw && raw !== normEmail(buyerEmail) && EMAIL_RE.test(raw) ? raw : null;
}

function isVerifiedInboundCallerLeg(call, phone) {
  const key = phoneKey10(phone);
  const aniKey = phoneKey10(call?.from_phone);
  return Boolean(key && aniKey && key === aniKey && String(call?.direction || '').toLowerCase() !== 'outbound');
}

function buildCallerAsServiceContact({ call, extracted, v2Extraction, contactPhone, buyerEmail }) {
  const v2Caller = v2Extraction?.caller || {};
  const phone = contactPhone || v2Caller.phone_e164 || null;
  return {
    first_name: trimOrNull(extracted?.first_name) || trimOrNull(v2Caller.first_name),
    last_name: trimOrNull(extracted?.last_name) || trimOrNull(v2Caller.last_name),
    phone,
    email: resolveDistinctCallerEmail(extracted, v2Caller, buyerEmail),
    role: String(v2Caller.relationship_to_property || '').trim().toLowerCase() || 'real_estate_agent',
    wants_notifications: true, is_billing_party: false, is_promoted_caller: true, caller_own_consent: isVerifiedInboundCallerLeg(call, phone),
  };
}

// Owner ruling 2026-12-15 ("fix"): non-caller transaction agents (real estate
// agents, listing agents) and home sellers must NEVER be auto-saved onto a
// customer's permanent Service Contact profile slots (where replying YES would
// hand them permanent buyer reschedule/tracker links). Keep them out of
// permanent slots, backfill existing unlabeled slots protectively, and surface
// access details in staff-only internal_notes.
function excludedRoleOf(contact) {
  for (const candidate of [contact?.role, contact?.on_site_role]) {
    const role = String(candidate || '').trim().toLowerCase();
    if (TRANSACTION_EXCLUDED_PROFILE_ROLES.has(role)) return role;
  }
  return null;
}

function rawSourceMatchesContact(src, contact) {
  if (!src || !contact) return false;
  const [sp, cp] = [phoneKey10(src.phone), phoneKey10(contact.phone)];
  if (sp && cp) return sp === cp;
  const [se, ce] = [normEmail(src.email), normEmail(contact.email)];
  if (se && ce) return se === ce;
  return sharesContactAnchor(src, contact) && !contactsConflictOnIdentity(src, contact);
}

function collectRawSecondarySources({ extracted, v2Extraction, call, withoutAnsweringStaffName } = {}) {
  const raw = [];
  if (extracted?.secondary_contact && typeof extracted.secondary_contact === 'object') {
    raw.push(extracted.secondary_contact);
  }
  if (v2Extraction) {
    const v2Canonical = canonicalV2Secondary(v2Extraction);
    if (v2Canonical) raw.push(v2Canonical);
    const v2Single = mapSecondaryContactToLegacy(v2Extraction.secondary_contact);
    if (v2Single) raw.push(v2Single);
    const v2Arr = Array.isArray(v2Extraction.secondary_contacts)
      ? v2Extraction.secondary_contacts.map(mapSecondaryContactToLegacy).filter(Boolean)
      : [];
    raw.push(...v2Arr);
  }
  return typeof withoutAnsweringStaffName === 'function' ? withoutAnsweringStaffName(raw, call || {}) : raw;
}

function findMatchedTransactionRole(contact, rawSources = []) {
  const direct = excludedRoleOf(contact);
  if (direct) return direct;
  for (const src of (Array.isArray(rawSources) ? rawSources : [])) {
    const srcRole = excludedRoleOf(src);
    if (srcRole && rawSourceMatchesContact(src, contact)) return srcRole;
  }
  return null;
}

function resolveExcludedTransactionRole(contact, rawSources = []) {
  if (!contact || typeof contact !== 'object') return null;
  if (contact.is_promoted_caller === true || contact.caller_own_consent === true || contact.is_billing_party === true) return null;
  return findMatchedTransactionRole(contact, rawSources);
}

function isExcludedSellerSideProfileContact(contact, { rawSources = [] } = {}) {
  return Boolean(resolveExcludedTransactionRole(contact, rawSources));
}

function partitionExcludedSellerSideContacts(contacts, { rawSources = [] } = {}) {
  const kept = [];
  const excluded = [];
  for (const c of (Array.isArray(contacts) ? contacts : [])) {
    if (!c) continue;
    const excludedRole = resolveExcludedTransactionRole(c, rawSources);
    if (excludedRole) {
      excluded.push({ ...c, role: excludedRole });
    } else if (c.is_billing_party === true && c.is_promoted_caller !== true && c.caller_own_consent !== true) {
      const recoveredRole = findMatchedTransactionRole(c, rawSources);
      kept.push(recoveredRole ? { ...c, role: recoveredRole } : c);
    } else {
      kept.push(c);
    }
  }
  return { kept, excluded };
}

function formatExcludedAccessContact(contact) {
  const name = [trimOrNull(contact?.first_name), trimOrNull(contact?.last_name)].filter(Boolean).join(' ');
  const phone = trimOrNull(contact?.phone);
  const email = trimOrNull(contact?.email);
  const role = trimOrNull(contact?.role);
  const detail = [phone, email, role && role !== 'unknown' ? role : null].filter(Boolean).join(', ');
  if (!name && !detail) return null;
  return name && detail ? `${name} (${detail})` : (name || detail);
}

function secondarySlotPrecheckReason({ customerId, contact, onSiteOnly, operatorAttach }) {
  if (!customerId || !contact) return 'skipped_no_intent';
  if (contact.wants_notifications !== true && !onSiteOnly && !operatorAttach) return 'skipped_no_intent';
  if (!operatorAttach && isExcludedSellerSideProfileContact(contact)) return 'skipped_seller_side_contact';
  return null;
}

function sanitizedExcludedLookup(contact) {
  const roleToRecord = excludedRoleOf(contact);
  if (!roleToRecord) return null;
  const safePhone = contact?.phone && !isImpossibleNanpPhone(contact.phone) ? contact.phone : null;
  const [cPhone, cEmail] = [phoneKey10(safePhone), normEmail(contact?.email)];
  return (cPhone || cEmail) ? { roleToRecord: roleToRecord.slice(0, 30), cPhone, cEmail } : null;
}

function slotMatchesExcludedContact(customer, slot, cPhone, cEmail) {
  const sPhone = phoneKey10(customer[slot.phone]);
  if (cPhone && sPhone) return cPhone === sPhone;
  const sEmail = normEmail(customer[slot.email]);
  return Boolean(cEmail && sEmail && cEmail === sEmail);
}

const isUnresolvedSlotRole = (v) => UNRESOLVED_SLOT_ROLES.has(String(v || '').trim().toLowerCase());

async function writeSlotRoleIfEmpty({ conn, customerId, customer, slot, roleToRecord, defaultDb }) {
  const wrote = await conn('customers')
    .where({ id: customerId })
    .where((q) => q.whereNull(slot.roleCol).orWhere(slot.roleCol, '').orWhere(slot.roleCol, 'unknown').orWhere(slot.roleCol, 'other'))
    .whereRaw('?? IS NOT DISTINCT FROM ?', [slot.name, customer[slot.name] ?? null])
    .whereRaw('?? IS NOT DISTINCT FROM ?', [slot.phone, customer[slot.phone] ?? null])
    .whereRaw('?? IS NOT DISTINCT FROM ?', [slot.email, customer[slot.email] ?? null])
    .update({ [slot.roleCol]: roleToRecord });
  if (!wrote) return null;
  const after = { ...customer, [slot.roleCol]: roleToRecord };
  await require('./service-contact-events').recordServiceContactChanges({
    customerId, before: customer, after, source: 'call', occurredAt: new Date(),
    ...(conn !== defaultDb ? { conn } : {}),
  });
  return after;
}

async function backfillExcludedSlotRole({ conn, customerId, contact }) {
  const lookup = conn && customerId ? sanitizedExcludedLookup(contact) : null;
  if (!lookup) return false;
  const customer = await conn('customers').where({ id: customerId }).first();
  if (!customer || (lookup.cPhone && phoneKey10(customer.phone) === lookup.cPhone)) return false;
  const { SERVICE_CONTACT_SLOTS } = require('./customer-contact');
  const defaultDb = require('../models/db');
  let snap = customer;
  let anyWrote = false;
  for (const slot of SERVICE_CONTACT_SLOTS) {
    if (!isUnresolvedSlotRole(snap[slot.roleCol]) || !slotMatchesExcludedContact(snap, slot, lookup.cPhone, lookup.cEmail)) continue;
    const next = await writeSlotRoleIfEmpty({ conn, customerId, customer: snap, slot, roleToRecord: lookup.roleToRecord, defaultDb });
    if (next) { snap = next; anyWrote = true; }
  }
  return anyWrote;
}

async function backfillExcludedSlotRoles({ enabled = true, conn, customerId, excludedContacts, logger, callSid }) {
  if (!enabled || !conn || !customerId || !Array.isArray(excludedContacts) || !excludedContacts.length) return 0;
  let count = 0;
  for (const contact of excludedContacts) {
    try {
      if (await backfillExcludedSlotRole({ conn, customerId, contact })) count += 1;
    } catch (err) {
      if (logger) logger.warn(`[call-proc] excluded contact role backfill skipped for ${callSid || 'call'}: ${err.code || err.name || 'db_error'}`);
    }
  }
  return count;
}

async function resolveSecondarySlotPrecheck({ conn, customerId, contact, onSiteOnly, operatorAttach }) {
  const reason = secondarySlotPrecheckReason({ customerId, contact, onSiteOnly, operatorAttach });
  if (reason !== 'skipped_seller_side_contact') return reason;
  return (await backfillExcludedSlotRole({ conn, customerId, contact }))
    ? 'skipped_seller_side_contact_role_backfilled'
    : reason;
}

function accessContactDedupeKey(contact) {
  const phoneKey = phoneKey10(contact?.phone);
  if (phoneKey) return `p:${phoneKey}`;
  const email = normEmail(contact?.email);
  if (email) return `e:${email}`;
  const name = `${normName(contact?.first_name)}|${normName(contact?.last_name)}`;
  return name === '|' ? '' : `n:${name}`;
}

function excludedAccessPhoneList(excludedContacts) {
  return (Array.isArray(excludedContacts) ? excludedContacts : []).map((c) => c?.phone).filter(Boolean);
}

function buildExcludedAccessContactsNote(excludedContacts) {
  const list = Array.isArray(excludedContacts) ? excludedContacts : [];
  const seen = new Set();
  const parts = [];
  for (const contact of list) {
    const key = accessContactDedupeKey(contact);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    const formatted = formatExcludedAccessContact(contact);
    if (formatted) parts.push(formatted);
  }
  return parts.length ? `${EXCLUDED_ACCESS_NOTE_PREFIX} ${parts.join('; ')}.` : null;
}

function extractNotedSection(notes) {
  const idx = notes.indexOf(EXCLUDED_ACCESS_NOTE_PREFIX);
  if (idx < 0) return { hasPrefix: false, sectionLower: '', phoneKeys: new Set() };
  const section = notes.slice(idx);
  const matches = section.match(/\d[\d\s().-]{8,}\d/g) || [];
  return { hasPrefix: true, sectionLower: section.toLowerCase(), phoneKeys: new Set(matches.map(phoneKey10).filter(Boolean)) };
}

function isContactAlreadyNoted(contact, notes, noted) {
  const formatted = formatExcludedAccessContact(contact);
  if (!formatted || notes.includes(formatted)) return true;
  if (!noted.hasPrefix) return false;
  const pKey = phoneKey10(contact?.phone);
  if (pKey && noted.phoneKeys.has(pKey)) return true;
  const email = normEmail(contact?.email);
  return Boolean(email && noted.sectionLower.includes(email));
}

function filterUnnotedAccessContacts(existingNotes, excludedContacts) {
  const list = Array.isArray(excludedContacts) ? excludedContacts : [];
  if (!list.length) return [];
  const notes = String(existingNotes || '');
  const noted = extractNotedSection(notes);
  return list.filter((c) => c && !isContactAlreadyNoted(c, notes, noted));
}

function buildAttachedCallInternalNote(existingNotes, callSid, excludedContacts) {
  const base = trimOrNull(existingNotes);
  const attachMarker = `Attached from phone call — Call SID: ${callSid}.`;
  const accessNote = buildExcludedAccessContactsNote(filterUnnotedAccessContacts(base, excludedContacts));
  return [base, (!base || !base.includes(attachMarker)) ? attachMarker : null, accessNote].filter(Boolean).join(' ');
}

async function appendExcludedAccessNoteOnReusedRow(trx, row, excludedContacts, { callId = null, skip = false } = {}) {
  if (skip || !row?.id || TERMINAL_BOOKING_STATUSES.has(String(row.status || ''))) return row;
  if (callId && row.source_call_log_id && String(row.source_call_log_id) !== String(callId)) return row;
  const accessNote = buildExcludedAccessContactsNote(filterUnnotedAccessContacts(row.internal_notes, excludedContacts));
  if (!accessNote) return row;
  const updated = await trx('scheduled_services')
    .where({ id: row.id })
    .whereRaw("position(? in COALESCE(internal_notes, '')) = 0", [accessNote])
    .update({
      internal_notes: trx.raw(
        "CASE WHEN COALESCE(BTRIM(internal_notes), '') = '' THEN ? ELSE internal_notes || ' ' || ? END",
        [accessNote, accessNote],
      ),
      updated_at: new Date(),
    })
    .returning('*');
  return (Array.isArray(updated) && updated[0]) || row;
}

function buildPromotedSecondaryContacts(secondaryContacts, buyerCandidate, callerContact, rawSources = []) {
  const others = (Array.isArray(secondaryContacts) ? secondaryContacts : []).filter((c) => {
    if (!c) return false;
    if (buyerCandidate.phoneKey && phoneKey10(c.phone) === buyerCandidate.phoneKey) return false;
    return !(buyerCandidate.email && normEmail(c.email) === buyerCandidate.email);
  });
  const { kept, excluded } = partitionExcludedSellerSideContacts(others, { rawSources });
  return {
    secondaryContacts: callerContact.phone || callerContact.email ? [callerContact, ...kept] : kept,
    excludedAccessContacts: excluded,
  };
}

function finalizeCallSecondaryContacts({ buyerPromotedAsCustomer, promotedBuyer, callSecondaryContacts, extracted, v2Extraction, call, withoutAnsweringStaffName }) {
  if (buyerPromotedAsCustomer) {
    return {
      callSecondaryContacts: promotedBuyer?.secondaryContacts || [],
      excludedAccessContacts: promotedBuyer?.excludedAccessContacts || [],
    };
  }
  const rawSources = collectRawSecondarySources({ extracted, v2Extraction, call, withoutAnsweringStaffName });
  const { kept, excluded } = partitionExcludedSellerSideContacts(callSecondaryContacts, { rawSources });
  return { callSecondaryContacts: kept, excludedAccessContacts: excluded };
}

async function fileBuyerPropertyConflictCard(db, { call, v2Extraction, conflictCustomerIds, buyerCandidate, logger }) {
  if (!call?.id) return;
  try {
    const { buildTriageItem } = require('./call-routing-gates');
    await db('triage_items').insert(buildTriageItem({
      callLogId: call.id, flag: BUYER_PROPERTY_CONFLICT_FLAG, extraction: v2Extraction || undefined,
      extraPayload: { conflict_customer_ids: conflictCustomerIds, buyer_name: `${buyerCandidate.firstName} ${buyerCandidate.lastName}`.trim() },
    })).onConflict(db.raw("(call_log_id, reason_code) WHERE status IN ('open', 'in_progress')")).ignore();
  } catch (err) {
    if (logger) logger.warn(`[call-proc] buyer property conflict triage insert failed: ${err.code || err.name || 'db_error'}`);
  }
}

function isEligibleForBuyerPromotion(opts) {
  if (!callRealtorBuyerBookingActive() || process.env.GATE_CALL_SECONDARY_CONTACT !== 'true') return false;
  if (opts.explicitUnlink || opts.customerLinkOverride) return false;
  return !(opts.extracted?.is_voicemail || opts.v2NonCustomerCallNature);
}

async function canReplacePrelinkedCustomer(db, opts, existingBuyerCustomer) {
  if (!opts.customerId) return true;
  if (existingBuyerCustomer && String(existingBuyerCustomer.id) === String(opts.customerId)) return true;
  if (opts.call?.id) {
    const existingVisit = await db('scheduled_services').where({ source_call_log_id: opts.call.id }).whereNot({ status: 'cancelled' }).first('id', 'customer_id');
    if (existingVisit && String(existingVisit.customer_id) !== String(existingBuyerCustomer?.id || '')) return false;
  }
  const linked = await db('customers').where({ id: opts.customerId }).first('id', 'phone');
  if (!linked) return true;
  const callerPhones = buildCallerPhoneSet({ extraction: opts.v2Extraction, callerPhone: opts.contactPhone, callerPhones: [opts.contactPhone, opts.extracted?.phone] });
  return callerPhones.has(phoneKey10(linked.phone));
}

function existingBuyerMatchesCandidate(existing, candidate) {
  if (!existing) return true;
  if (distinctPersonName(existing.first_name, existing.last_name, candidate.firstName, candidate.lastName)) return false;
  const exEmail = normEmail(existing.email);
  return !exEmail || exEmail === candidate.email;
}

function parseCallMetadata(call) {
  if (!call?.metadata) return {};
  if (typeof call.metadata === 'object') return call.metadata;
  try { return JSON.parse(call.metadata); } catch { return {}; }
}

function callerIsConsentedSlotOnCustomer(customer, callerPhones) {
  if (!customer?.service_contacts_consent_at || !callerPhones?.size) return false;
  const { SERVICE_CONTACT_SLOTS, unconsentedSlotPhoneKeys } = require('./customer-contact');
  const unconsented = unconsentedSlotPhoneKeys(customer);
  return SERVICE_CONTACT_SLOTS.some((s) => {
    const k = phoneKey10(customer[s.phone]);
    return Boolean(k && callerPhones.has(k) && !unconsented.has(k));
  });
}

function canLinkExistingBuyerCustomer(existing, opts) {
  if (!existing) return true;
  const callMeta = parseCallMetadata(opts.call);
  if (callMeta.created_customer_id && String(callMeta.created_customer_id) === String(existing.id)) return true;
  const legKey = verifiedCallLegPhoneKey(opts.call);
  return legKey ? callerIsConsentedSlotOnCustomer(existing, new Set([legKey])) : false;
}

async function checkExistingBuyerConflicts(opts, candidate, buyerMatches) {
  if (buyerMatches.length > 1) return { reason: 'buyer_phone_ambiguous', conflictCustomerIds: [], fileCard: false };
  const existing = buyerMatches[0] || null;
  if (!existing) return null;
  if (!existingBuyerMatchesCandidate(existing, candidate)) {
    return { reason: 'buyer_phone_identity_conflict', conflictCustomerIds: [existing.id], fileCard: true };
  }
  if (!canLinkExistingBuyerCustomer(existing, opts)) {
    return { reason: 'existing_buyer_requires_review', conflictCustomerIds: [existing.id], fileCard: true };
  }
  return null;
}

async function lookupAndVerifyBuyerTarget(opts, candidate) {
  const buyerMatches = await opts.db('customers').whereNull('deleted_at')
    .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [candidate.phoneKey]).select('*');
  const buyerConflict = await checkExistingBuyerConflicts(opts, candidate, buyerMatches);
  if (buyerConflict) {
    if (buyerConflict.fileCard) {
      await fileBuyerPropertyConflictCard(opts.db, {
        call: opts.call, v2Extraction: opts.v2Extraction, conflictCustomerIds: buyerConflict.conflictCustomerIds, buyerCandidate: candidate, logger: opts.logger,
      });
    }
    return { promoted: false, conflict: true, reason: buyerConflict.reason, ...(buyerConflict.conflictCustomerIds.length ? { conflictCustomerIds: buyerConflict.conflictCustomerIds } : {}) };
  }
  const existingBuyerCustomer = buyerMatches[0] || null;
  if (!(await canReplacePrelinkedCustomer(opts.db, opts, existingBuyerCustomer))) return { promoted: false, conflict: false };
  const ownerCheck = await findConflictingPropertyOwner(opts.db, { buyerCustomerId: existingBuyerCustomer?.id || null, address: opts.extracted || {} });
  if (ownerCheck.conflict) {
    if (ownerCheck.reason !== 'missing_property_address') {
      await fileBuyerPropertyConflictCard(opts.db, {
        call: opts.call, v2Extraction: opts.v2Extraction, conflictCustomerIds: ownerCheck.conflictCustomerIds, buyerCandidate: candidate, logger: opts.logger,
      });
    }
    return { promoted: false, conflict: true, reason: ownerCheck.reason || 'existing_property_owner_conflict', conflictCustomerIds: ownerCheck.conflictCustomerIds };
  }
  const callerContact = buildCallerAsServiceContact({ call: opts.call, extracted: opts.extracted, v2Extraction: opts.v2Extraction, contactPhone: opts.contactPhone, buyerEmail: candidate.email });
  const rawSources = collectRawSecondarySources(opts);
  const promotedContacts = buildPromotedSecondaryContacts(opts.secondaryContacts, candidate, callerContact, rawSources);
  return {
    promoted: true, conflict: false, buyer: candidate, existingBuyerCustomer, callerContact,
    secondaryContacts: promotedContacts.secondaryContacts,
    excludedAccessContacts: promotedContacts.excludedAccessContacts,
  };
}

async function resolveRealtorBuyerCustomerTarget(opts) {
  if (!isEligibleForBuyerPromotion(opts)) return { promoted: false, conflict: false };
  const candidate = selectSinglePayingBuyerCandidate({
    extraction: opts.v2Extraction, secondaryContacts: opts.secondaryContacts, callerPhone: opts.contactPhone,
    callerPhones: [opts.contactPhone, opts.extracted?.phone], callerFirstName: opts.extracted?.first_name,
    callerLastName: opts.extracted?.last_name, call: opts.call, withoutAnsweringStaffName: opts.withoutAnsweringStaffName,
  });
  if (!candidate) return { promoted: false, conflict: false };
  try {
    return await lookupAndVerifyBuyerTarget(opts, candidate);
  } catch (err) {
    if (opts.logger) opts.logger.warn(`[call-proc] buyer-as-customer lookup failed — failing closed: ${err.code || err.name || 'db_error'}`);
    return { promoted: false, conflict: true, reason: 'lookup_failed' };
  }
}

async function ensureBuyerPrimaryNotifyPrefs(db, customerId, logger) {
  if (!customerId) return;
  try {
    await db('notification_prefs').where({ customer_id: customerId })
      .update({ appointment_notify_primary: true, service_report_notify_primary: true, updated_at: new Date() });
  } catch (err) {
    if (logger) logger.warn(`[call-proc] buyer primary notify prefs update failed: ${err.code || err.name || 'db_error'}`);
  }
}

function splitCommaCityZip(addrLine, capitalizeName) {
  const parts = addrLine.split(',').map((p) => p.trim());
  if (parts.length < 2) return null;
  const cityZip = parts[parts.length - 1].match(/^(.+?)\s*(?:FL\s*)?(\d{5})?$/i);
  if (!cityZip) return { addrLine: parts[0], addrCity: '', addrZip: '' };
  return { addrLine: parts[0], addrCity: capitalizeName(cityZip[1].replace(/\s*FL\s*/i, '').trim()), addrZip: cityZip[2] || '' };
}

function parseBuyerAddressFields(extracted, capitalizeName) {
  const src = extracted || {};
  const split = src.address_line1 && !src.city ? splitCommaCityZip(src.address_line1, capitalizeName) : null;
  return {
    addrLine: trimOrNull(split ? split.addrLine : src.address_line1),
    addrLine2: String(src.address_line2 || '').trim().slice(0, 100) || null,
    addrCity: trimOrNull(split ? split.addrCity : src.city),
    addrState: src.state || 'FL',
    addrZip: trimOrNull(split?.addrZip || src.zip),
  };
}

function generateBuyerReferralCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return 'WAVES-' + Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

function resolvePropertyLockKey(opts) {
  const addr = parseBuyerAddressFields(opts.extracted, opts.capitalizeName || ((s) => s));
  if (!addr.addrLine) return null;
  const { splitUnitFirstLine } = require('../utils/address-normalizer');
  const unitFirst = splitUnitFirstLine(addr.addrLine);
  const { addressKey } = require('./customer-property-address-keys');
  return addressKey({
    address_line1: unitFirst ? unitFirst.rest : addr.addrLine,
    address_line2: addr.addrLine2 || (unitFirst ? unitFirst.unit : null),
    city: addr.addrCity, zip: addr.addrZip,
  }) || null;
}

async function verifyBuyerCreationUnderLock(trx, opts, buyer) {
  const { lockSmsPhone } = require('../utils/customer-comms-lock');
  await lockSmsPhone(trx, buyer.phoneE164);
  const propKey = resolvePropertyLockKey(opts);
  if (propKey) await trx.raw("SELECT pg_advisory_xact_lock(hashtext('call-realtor-buyer-property'), hashtext(?))", [propKey]);
  const existingUnderLock = await trx('customers').whereNull('deleted_at')
    .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [buyer.phoneKey]).select('*');
  const buyerConflict = await checkExistingBuyerConflicts(opts, buyer, existingUnderLock);
  if (buyerConflict) return { outcome: 'conflict', ...buyerConflict };
  const matchedExisting = existingUnderLock.length === 1 ? existingUnderLock[0] : null;
  const ownerCheck = await findConflictingPropertyOwner(trx, { buyerCustomerId: matchedExisting ? matchedExisting.id : null, address: opts.extracted || {} });
  if (ownerCheck.conflict) {
    return {
      outcome: 'conflict', reason: ownerCheck.reason || 'existing_property_owner_conflict',
      conflictCustomerIds: ownerCheck.conflictCustomerIds, fileCard: ownerCheck.reason !== 'missing_property_address',
    };
  }
  return matchedExisting ? { outcome: 'existing', existingBuyerCustomer: matchedExisting } : { outcome: 'insert' };
}

const ACCOUNT_CONFLICT_CODES = new Set(['PHONE_MATCH_CONFIRM', 'EMAIL_MATCH_CONFIRM', 'EMAIL_MATCH_AMBIGUOUS']);
const existingBuyerReviewConflict = (id) => ({
  conflict: {
    outcome: 'conflict', reason: 'existing_buyer_requires_review',
    conflictCustomerIds: id ? [id] : [], fileCard: true,
  },
});

const isExistingAccountMatch = (account) => Boolean(account && (account.existingCustomer || account.matchType || account.created === false));

async function ensureFreshBuyerAccountInTrx(trx, buyer) {
  try {
    const account = await require('../routes/admin-customers').ensureCustomerAccount(trx, {
      firstName: buyer.firstName, lastName: buyer.lastName, phone: buyer.phoneE164, email: buyer.email, matchEmail: true,
    });
    if (isExistingAccountMatch(account)) return existingBuyerReviewConflict(account.existingCustomer && account.existingCustomer.id);
    return { account };
  } catch (err) {
    if (err && err.statusCode === 409 && ACCOUNT_CONFLICT_CODES.has(err.code)) {
      return existingBuyerReviewConflict(err.match && err.match.id);
    }
    throw err;
  }
}

function buildPromotedBuyerInsertRow(opts, target, account) {
  const { call, extracted } = opts;
  const { buyer } = target;
  const addr = parseBuyerAddressFields(extracted, opts.capitalizeName);
  const loc = opts.resolveLocation(addr.addrCity || '');
  const numberConfig = opts.twilioNumbers.findByNumber(call.to_phone);
  const leadSource = numberConfig ? opts.twilioNumbers.getLeadSourceFromNumber(call.to_phone) : { source: 'phone_call' };
  const noLoginKeys = [...new Set((target.secondaryContacts || []).map((c) => phoneKey10(c?.phone)).filter(Boolean))];
  const promotedCallerKey = phoneKey10(target.callerContact?.phone);
  const servicePrefs = {
    ...(noLoginKeys.length ? { no_login_slot_phone_keys: noLoginKeys } : {}),
    ...(promotedCallerKey ? { promoted_caller_slot_phone_keys: [promotedCallerKey] } : {}),
  };
  return opts.applyContactNormalization({
    account_id: account.accountId, is_primary_profile: !account.existingCustomer,
    profile_label: account.existingCustomer ? 'Additional property' : 'Primary',
    first_name: buyer.firstName, last_name: buyer.lastName, phone: buyer.phoneE164, email: buyer.email,
    address_line1: addr.addrLine, address_line2: addr.addrLine2, city: addr.addrCity, state: addr.addrState, zip: addr.addrZip,
    ...(Object.keys(servicePrefs).length ? { service_preferences: JSON.stringify(servicePrefs) } : {}),
    referral_code: generateBuyerReferralCode(), lead_source: leadSource.source || 'phone_call',
    lead_source_detail: leadSource.detail || numberConfig?.domain || 'inbound call',
    pipeline_stage: 'new_lead', pipeline_stage_changed_at: new Date(), nearest_location_id: loc.id,
  });
}

async function insertPromotedBuyerCustomer(opts, target) {
  const { db, call, procToken, logger } = opts;
  const { buyer } = target;
  let newCust = null;
  let lockResult = null;
  try {
    await db.transaction(async (trx) => {
      lockResult = await verifyBuyerCreationUnderLock(trx, opts, buyer);
      if (lockResult.outcome !== 'insert') return;
      const ensured = await ensureFreshBuyerAccountInTrx(trx, buyer);
      if (ensured.conflict) throw Object.assign(new Error('buyer account conflict under lock'), { lockConflict: ensured.conflict });
      [newCust] = await trx('customers').insert({
        account_id: ensured.account.accountId,
        ...buildPromotedBuyerInsertRow(opts, target, ensured.account),
      }).returning('*');
      const linked = await trx('call_log').where({ id: call.id, processing_token: procToken }).update({
        customer_id: newCust.id,
        metadata: trx.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{created_customer_id}', ?::jsonb, true)", [JSON.stringify(String(newCust.id))]),
        updated_at: new Date(),
      });
      if (!linked) throw Object.assign(new Error('processing claim lost during promoted buyer creation — rolled back'), { claimLost: true });
    });
  } catch (err) {
    if (!err?.lockConflict) throw err;
    lockResult = err.lockConflict;
  }
  if (lockResult?.outcome === 'conflict') {
    if (lockResult.fileCard) {
      await fileBuyerPropertyConflictCard(db, {
        call, v2Extraction: opts.v2Extraction, conflictCustomerIds: lockResult.conflictCustomerIds, buyerCandidate: buyer, logger,
      });
    }
    return lockResult;
  }
  if (lockResult?.outcome === 'existing') return lockResult;
  await require('./customer-default-rows').createDefaultCustomerRows(db, newCust.id)
    .catch((e) => logger.warn(`[call-proc] buyer default rows create failed for ${newCust.id}: ${e.code || e.name || 'db_error'}`));
  await ensureBuyerPrimaryNotifyPrefs(db, newCust.id, logger);
  await require('./call-created-customer-line-type').flagNonMobileCallCustomer({ customerId: newCust.id, phone: buyer.phoneE164, name: `${buyer.firstName} ${buyer.lastName}`.trim() });
  if (require('../config/feature-gates').callLeadLazyStripeLive?.() !== true) {
    await require('./stripe').ensureStripeCustomer(newCust.id).catch((e) => logger.warn(`[call-proc] Stripe customer create failed for ${newCust.id}: ${e.code || e.name || 'error'}`));
  }
  return { outcome: 'created', customer: newCust };
}

async function linkExistingPromotedBuyer(opts, target) {
  const custId = target.existingBuyerCustomer.id;
  if (opts.call?.id && opts.procToken && String(opts.customerId || '') !== String(custId)) {
    const linked = await opts.db('call_log').where({ id: opts.call.id, processing_token: opts.procToken }).update({ customer_id: custId, updated_at: new Date() });
    if (!linked) return { promoted: false, conflict: false, claimLost: true };
  }
  await opts.backfillLinkedCustomerFromExtraction({
    customerId: custId, existing: target.existingBuyerCustomer,
    extracted: { ...opts.extracted, first_name: target.buyer.firstName, last_name: target.buyer.lastName, email: target.buyer.email },
    source: 'call-realtor-buyer-backfill',
  });
  return { promoted: true, conflict: false, customerId: custId, createdCustomerFromCall: false, ...target };
}

async function createOrLinkPromotedBuyerCustomer(opts) {
  const target = await resolveRealtorBuyerCustomerTarget(opts);
  if (!target.promoted) return { promoted: false, conflict: Boolean(target.conflict), reason: target.reason || null, ...(target.conflictCustomerIds ? { conflictCustomerIds: target.conflictCustomerIds } : {}) };
  if (target.existingBuyerCustomer) return linkExistingPromotedBuyer(opts, target);
  try {
    const result = await insertPromotedBuyerCustomer(opts, target);
    if (result.outcome === 'conflict') {
      return { promoted: false, conflict: true, reason: result.reason, ...(result.conflictCustomerIds?.length ? { conflictCustomerIds: result.conflictCustomerIds } : {}) };
    }
    if (result.outcome === 'existing') return linkExistingPromotedBuyer(opts, { ...target, existingBuyerCustomer: result.existingBuyerCustomer });
    const newCust = result.customer;
    if (opts.logger) opts.logger.info(`[call-proc] Created buyer customer ${newCust.id} from realtor/lender call`);
    return { promoted: true, conflict: false, customerId: newCust.id, createdCustomerFromCall: true, ...target };
  } catch (err) {
    if (err?.claimLost) return { promoted: false, conflict: false, claimLost: true };
    throw err;
  }
}

function isPromotedCallerOptinEligible({ customerId, secondaryEntry, persistResult, v2DoNotContact, canSmsCaller }) {
  if (secondaryEntry?.caller_own_consent !== true || !customerId || v2DoNotContact || !canSmsCaller) return null;
  const okResult = persistResult === 'written' || String(persistResult || '').startsWith('skipped_phone_on_record');
  return okResult ? (phoneKey10(secondaryEntry?.phone) || null) : null;
}

async function recordPromotedCallerSlotPhone(db, customerId, phoneKey) {
  await db('customers')
    .where({ id: customerId })
    .whereRaw("NOT (COALESCE(service_preferences -> 'promoted_caller_slot_phone_keys', '[]'::jsonb) @> jsonb_build_array(?::text))", [phoneKey])
    .update({
      service_preferences: db.raw(
        "jsonb_set(COALESCE(service_preferences, '{}'::jsonb), '{promoted_caller_slot_phone_keys}', COALESCE(service_preferences -> 'promoted_caller_slot_phone_keys', '[]'::jsonb) || to_jsonb(?::text))",
        [phoneKey],
      ),
    });
}

async function confirmPromotedCallerServiceContactOptin(db, args) {
  const key = isPromotedCallerOptinEligible(args);
  if (!key) return false;
  const { customerId, secondaryEntry, logger } = args;
  try {
    const existing = await db('recipient_optin').where({ customer_id: customerId, phone_key: key }).first('status');
    if (existing?.status === 'declined') return false;
    const now = new Date();
    await db('recipient_optin').insert({
      phone_key: key, phone_e164: String(secondaryEntry.phone).trim(), status: 'confirmed',
      customer_id: customerId, requested_by: CALLER_REALTOR_OPTIN_SOURCE, requested_at: now, confirmed_at: now,
    }).onConflict(['customer_id', 'phone_key']).merge({
      status: db.raw("CASE WHEN recipient_optin.status = 'declined' THEN recipient_optin.status ELSE 'confirmed' END"),
      confirmed_at: db.raw("CASE WHEN recipient_optin.status = 'declined' THEN recipient_optin.confirmed_at ELSE COALESCE(recipient_optin.confirmed_at, EXCLUDED.confirmed_at) END"),
      updated_at: now,
    });
    const after = await db('recipient_optin').where({ customer_id: customerId, phone_key: key }).first('status');
    if (after?.status === 'declined') return false;
    const restore = args.restoreConfirmedPhone || ((cid, pk) => require('./recipient-optin').restoreConfirmedPhone(cid, pk));
    await restore(customerId, key);
    await recordPromotedCallerSlotPhone(db, customerId, key);
    return true;
  } catch (err) {
    if (logger) logger.warn(`[call-proc] promoted realtor opt-in confirm failed: ${err.code || err.name || 'db_error'}`);
    return false;
  }
}

// Owner ruling 2026-12-14 ("build direct", dark behind GATE_CALL_REALTOR_BUYER_BOOKING):
// When a realtor/lender books for a promoted buyer with full buyer contact info, confirmation
// and AutoPay texts route directly to the buyer (bearer estimate links remain excluded).
function resolveImpliedSmsRouting({ v2SmsClearedByImpliedConsent, smsPhone, contactPhone, buyerPromotedAsCustomer }) {
  const targetKey = phoneKey10(smsPhone);
  const callerKey = phoneKey10(contactPhone);
  const directBuyerCleared = Boolean(buyerPromotedAsCustomer && callRealtorBuyerBookingActive());
  const smsTargetIsInboundAni = Boolean(targetKey && targetKey === callerKey);
  const redirectImpliedToAni = Boolean(!directBuyerCleared && v2SmsClearedByImpliedConsent && !smsTargetIsInboundAni && callerKey);
  const holdImpliedSmsLeg = Boolean(!directBuyerCleared && v2SmsClearedByImpliedConsent && !smsTargetIsInboundAni && !redirectImpliedToAni);
  return { smsTargetIsInboundAni, redirectImpliedToAni, holdImpliedSmsLeg, smsRecipient: redirectImpliedToAni ? contactPhone : smsPhone };
}

function rodentArrangerBookingBlocked({ extraction, buyerPromotedAsCustomer, catalogRow, serviceResolution, forceAssessment }) {
  if (!callRealtorBuyerBookingActive()) return false;
  const rel = String(extraction?.caller?.relationship_to_property || '').trim().toLowerCase();
  if (!INSPECTION_ARRANGER_ROLES.has(rel) || !isRodentInspectionRequest(extraction?.service_request)) return false;
  if (REALTOR_LENDER_ROLES.has(rel) && !buyerPromotedAsCustomer) return true;
  if (forceAssessment) return true;
  const finalName = catalogRow?.name || serviceResolution?.service || '';
  return !isRodentInspectionRequest({ service_intent: 'inspection_only', specific_service_name: finalName });
}

function projectBuyerContact(promotedBuyer, extracted, phone) {
  if (!promotedBuyer?.promoted || !promotedBuyer.buyer) return { contactExtracted: extracted, contactPhone: phone };
  const b = promotedBuyer.buyer;
  return {
    contactExtracted: { ...extracted, first_name: b.firstName, last_name: b.lastName, phone: b.phoneE164, email: b.email },
    contactPhone: b.phoneE164,
  };
}

function buildSecondarySlotServicePrefsPatch({ conn, customer, contact, serviceContactSlots, holdPhone, officeConfirmedBy, clearConsent, blockContactLogin, callerPromotedArranger }) {
  const key = phoneKey10(contact?.phone);
  if (!key) return {};
  let expr = "COALESCE(service_preferences, '{}'::jsonb)";
  const bindings = [];
  const coveredKeys = serviceContactSlots.map((sl) => phoneKey10(customer[sl.phone])).filter(Boolean);
  if (holdPhone) {
    expr = `jsonb_set(jsonb_set(${expr}, '{unconsented_slot_phone_keys}', COALESCE(service_preferences -> 'unconsented_slot_phone_keys', '[]'::jsonb) || to_jsonb(?::text)), '{consent_covered_phone_keys}', COALESCE(service_preferences -> 'consent_covered_phone_keys', '[]'::jsonb) || ?::jsonb)`;
    bindings.push(key, JSON.stringify(customer.service_contacts_consent_at ? coveredKeys : []));
    if (officeConfirmedBy) {
      expr = `jsonb_set(${expr}, '{office_confirmed_slot_phones}', COALESCE(service_preferences -> 'office_confirmed_slot_phones', '[]'::jsonb) || ?::jsonb)`;
      bindings.push(JSON.stringify([{ phone_key: key, by: String(officeConfirmedBy), at: new Date().toISOString(), source: 'family_card_attach' }]));
    }
  } else if (clearConsent) {
    expr = `jsonb_set(${expr}, '{consent_covered_phone_keys}', ?::jsonb)`;
    bindings.push(JSON.stringify(coveredKeys));
  }
  if (blockContactLogin) {
    expr = `jsonb_set(${expr}, '{no_login_slot_phone_keys}', COALESCE(service_preferences -> 'no_login_slot_phone_keys', '[]'::jsonb) || to_jsonb(?::text))`;
    bindings.push(key);
  }
  if (callerPromotedArranger || contact?.is_promoted_caller) {
    expr = `jsonb_set(${expr}, '{promoted_caller_slot_phone_keys}', COALESCE(service_preferences -> 'promoted_caller_slot_phone_keys', '[]'::jsonb) || to_jsonb(?::text))`;
    bindings.push(key);
  }
  return bindings.length ? { service_preferences: conn.raw(expr, bindings) } : {};
}

function selectSameCallConfirmationExtraContacts({ contacts, v2SmsConsentExplicit, promotedCallerConfirmedKey, smsPhone, optinClaimFailedPhones }) {
  const smsKey = phoneKey10(smsPhone);
  const allowExplicit = Boolean(v2SmsConsentExplicit);
  const allowCallerKey = phoneKey10(promotedCallerConfirmedKey);
  if (!allowExplicit && !allowCallerKey) return [];
  return (Array.isArray(contacts) ? contacts : []).filter((c) => {
    const k = phoneKey10(c?.phone);
    if (!k || k === smsKey || optinClaimFailedPhones?.has(k)) return false;
    return allowExplicit || k === allowCallerKey;
  });
}

const shouldSkipCrossCustomerSlotCheck = (contact, callerPromotedArranger) => !contact?.phone || callerPromotedArranger === true;
const effectiveSecondarySmsConsent = (v2SmsConsentExplicit, secondaryEntry, v2SmsClearedByImpliedConsent) => Boolean(v2SmsConsentExplicit || (secondaryEntry?.caller_own_consent === true && v2SmsClearedByImpliedConsent));
const explicitOptinEligibleForSecondary = (v2SmsConsentExplicit, secondaryEntry) => Boolean(v2SmsConsentExplicit && secondaryEntry?.caller_own_consent !== true);
const maybeQueueExplicitOptinAsk = (secondaryEntry, queueFn, opts) => (secondaryEntry?.caller_own_consent === true ? { queued: false } : queueFn(opts));

const resolveEffectiveRoutingBlocked = (alreadyBlocked, opts) => Boolean(alreadyBlocked || rodentArrangerBookingBlocked(opts));
const canAttachConfirmationEstimateLink = ({ smsBody, redirectImpliedToAni, buyerPromotedAsCustomer, recipientIsSavedCustomerPhone, estimateLinkGateOn, estimateLinkPrereqOn }) => (
  Boolean(smsBody && !redirectImpliedToAni && !buyerPromotedAsCustomer && recipientIsSavedCustomerPhone && estimateLinkGateOn && estimateLinkPrereqOn)
);

module.exports = {
  TERMINAL_BOOKING_STATUSES, BUYER_PROPERTY_CONFLICT_FLAG, CALLER_REALTOR_OPTIN_SOURCE, callRealtorBuyerBookingActive,
  isRodentInspectionRequest, selectSinglePayingBuyerCandidate, isAuthorizedRodentInspectionArrangerBooking,
  findConflictingPropertyOwner, resolveRealtorBuyerCustomerTarget, createOrLinkPromotedBuyerCustomer,
  confirmPromotedCallerServiceContactOptin, ensureBuyerPrimaryNotifyPrefs, resolveImpliedSmsRouting,
  rodentArrangerBookingBlocked, resolveEffectiveRoutingBlocked, canAttachConfirmationEstimateLink,
  projectBuyerContact, buildSecondarySlotServicePrefsPatch, selectSameCallConfirmationExtraContacts,
  shouldSkipCrossCustomerSlotCheck, effectiveSecondarySmsConsent, explicitOptinEligibleForSecondary,
  maybeQueueExplicitOptinAsk, isExcludedSellerSideProfileContact, partitionExcludedSellerSideContacts,
  secondarySlotPrecheckReason, resolveSecondarySlotPrecheck, backfillExcludedSlotRole, backfillExcludedSlotRoles,
  buildExcludedAccessContactsNote, excludedAccessPhoneList, buildAttachedCallInternalNote, appendExcludedAccessNoteOnReusedRow,
  finalizeCallSecondaryContacts, collectRawSecondarySources, resolveExcludedTransactionRole,
};
