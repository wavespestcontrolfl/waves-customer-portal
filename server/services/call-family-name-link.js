/**
 * Family-member call -> suggested account(s) for the office, by spoken full name
 * (owner ruling 2026-10-08: SUGGEST ONLY; the earlier auto-link was dropped).
 *
 * The audited case: a daughter called for her mother by full name from a number no
 * account carried; the call linked to no account, the accepted visit was never
 * booked and address cards were filed. The extraction already carries the account
 * holder: the caller's relationship is `family_member` and the named parent is the
 * call's V2 `secondary_contact`.
 *
 * This module only READS. When a family caller names a holder and at least one LIVE
 * customer (whereLiveCustomer: customer stage, active, not soft-deleted, so
 * merged-away rows never match) has that exact first and last name (case and
 * whitespace ignored, no fuzzy match), it files ONE advisory `family_account_candidates`
 * card listing each candidate with an "address matches" mark when the stated address
 * is that account's. Staff confirm, then link the call with the existing call relink
 * action. Nothing is linked, saved, texted or enrolled here, so the call behaves
 * exactly as it did before, plus the card. A reprocess refreshes the open card from the new extraction
 * and retires it (auto-dismissed) when the suggestion is gone.
 *
 * The caller's OWN account (2026-10-10 call audit, owner 2026-10-12; same suggest-only card).
 * Three callers reached Waves from a number no account carried and the call linked to no
 * account: a property manager whose phone number had changed, a relative calling about a
 * booked visit under a different last name, and a caller who gave a first name only. When
 * the family rule above suggests nothing, the same card lists the account the caller looks
 * like, on ONE of three bases, tried in this order (matchCallerOwnAccounts):
 *   1. caller_full_name: live customers with the caller's own exact first and last name.
 *   2. caller_first_name_recent_visit: an existing-customer call (the model's call_nature);
 *      customers with the caller's first name who have a visit on the calendar within
 *      RECENT_DAYS days of the call, either side.
 *   3. caller_first_name_city_recent: the caller gave no last name; customers with that
 *      first name in the city stated on the call (never one address validation filled in)
 *      whose record was created within RECENT_DAYS days
 *      before the call.
 * Replayed on 60 days of stored calls each basis found exactly one account every time it
 * fired (about five cards in all). A basis that finds more than MAX_OWN_CANDIDATES accounts
 * suggests nothing: a common first name is not evidence.
 *
 * A phone number the caller gave for another person (2026-10-12 call audit; same suggest-only
 * card, basis contact_phone_on_account). A caller on an unknown number asked for service for
 * the homeowner and gave the homeowner's number; that number was the phone on an existing
 * account, and the call became a new lead. When the family rule suggests nothing, the card
 * lists the active accounts whose OWN phone (phone or secondary_phone, never a service-contact
 * slot: an agent's number sits in many accounts' slots) is a number the caller gave for someone
 * else. More than MAX_OWN_CANDIDATES accounts suggests nothing. This basis is tried before the
 * caller's-own-account bases: a spoken number is stronger evidence than a first name.
 *
 * An office callback's voicemail number (basis callback_spoken_number). The
 * admin "Call back" dials the voicemail's caller ID, but the voicemail said another number to call, and exactly
 * one live account has that number as its PRIMARY phone under the same first name (the rules are in
 * call-recording-processor findCustomerViaCallbackSpokenNumber). Same suggest-only card; the pass also mints no
 * customer around it. Anyone can name any number in a voicemail, so nothing is linked.
 *
 * A service address an account already has (basis stated_address_on_account, owner
 * 2026-10-24 "yes build"). A daughter called from her own number for her mother; the names came through spelled a little
 * differently, so no name basis fired and the pass minted a third record for one house. After the bases above find nothing,
 * a LIVE account at the same house number and street (the existing sameHouseNumberStreet rules: a stated unit must equal the
 * unit on file, and the stated ZIP or city must agree) is suggested. At most MAX_OWN_CANDIDATES accounts; more is not
 * evidence. The card carries what the office needs to attach the caller as a service contact (name, number, the role the call
 * gave); the Attach and New customer actions live in routes/admin-triage.js. Still read-only here.
 *
 * No card: the caller is not a family member, no full name was named, a voicemail
 * (a one-sided transcription never names an account), an outbound call, a call that
 * is already linked or was unlinked on purpose, a number some live account already
 * knows, or no live name match.
 */

const db = require('../models/db');
const logger = require('./logger');
const { whereLiveCustomer, CUSTOMER_STAGES } = require('./customer-stages');
const { sameHouseNumberStreet } = require('./call-triage-flags');
const { unitAnywhereOnLine } = require('../utils/address-normalizer');
const { combinedUnitsOnFile, statedUnitFits } = require('../utils/combined-units');
const { findKnownCallerCustomer } = require('../utils/known-caller-phone');
const { phoneMatchDigits, phoneIdentityKey } = require('../utils/phone');
const { lockTriageCall, syncCallReviewStatus } = require('../utils/triage-locks');
const { canonicalV2Secondary, mapSecondaryContactsToLegacy } = require('../utils/extraction-compat');
const { etDateString, addETDays } = require('../utils/datetime-et');

// Roles the model may give the person the family caller names. A named person the model
// tagged as an arranger, tenant, buyer, lender and so on is someone else, never the holder.
const HOLDER_ROLES = new Set(['family_member', 'spouse_partner', 'other', 'unknown', '']);

// How many candidates a card lists.
const MAX_CANDIDATES = 5;

function normName(value) {
  return String(value || '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function fullNameKey(contact) {
  const first = normName(contact && contact.first_name);
  const last = normName(contact && contact.last_name);
  return first && last ? `${first}|${last}` : null;
}

function displayName(contact) {
  return [contact && contact.first_name, contact && contact.last_name]
    .map((v) => String(v || '').trim()).filter(Boolean).join(' ');
}

/**
 * The account holder the family caller named, or null. Exactly one distinct full name must
 * qualify; two different named relatives is ambiguous and suggests nothing.
 */
function pickNamedAccountHolder({ callerRelationship, caller = {}, secondaryContacts = [] } = {}) {
  if (String(callerRelationship || '').trim().toLowerCase() !== 'family_member') return null;
  const callerKey = fullNameKey(caller);
  const byKey = new Map();
  for (const contact of Array.isArray(secondaryContacts) ? secondaryContacts : []) {
    const key = fullNameKey(contact);
    if (!key || !HOLDER_ROLES.has(String(contact.role || '').trim().toLowerCase())) continue;
    // The model sometimes copies the caller into the second-person slot.
    if (callerKey && key === callerKey) continue;
    if (!byKey.has(key)) {
      byKey.set(key, { first_name: String(contact.first_name).trim(), last_name: String(contact.last_name).trim(), key });
    }
  }
  return byKey.size === 1 ? [...byKey.values()][0] : null;
}

// Live customers whose first AND last name equal the spoken name, compared in SQL on trimmed,
// whitespace-collapsed, lower-cased text.
async function findLiveCustomersByFullName(conn, holder, { limit = MAX_CANDIDATES } = {}) {
  const squash = (col) => `lower(btrim(regexp_replace(COALESCE(${col}, ''), '\\s+', ' ', 'g')))`;
  return conn('customers')
    .modify(whereLiveCustomer)
    .whereRaw(`${squash('first_name')} = ?`, [normName(holder.first_name)])
    .whereRaw(`${squash('last_name')} = ?`, [normName(holder.last_name)])
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(limit)
    .select('id', 'first_name', 'last_name', 'city', 'address_line1', 'address_line2', 'zip');
}

// Does the call's stated address (as originally spoken, before Google correction) match the
// account's on-file address? House number and street (the existing sameHouseNumberStreet key),
// ZIP and city when the call stated them, and the unit, fail closed: a stated unit needs the same
// unit on file, read in either position (address_line2, trailing, or the legacy unit-first form). An account that holds
// several units ("Unit A And B") matches each of them, and matches when no unit was stated (combined-units.js).
function statedAddressCorroborates(stated, customer) {
  const street = String((stated && stated.street_line_1) || '').trim();
  const combined = combinedUnitsOnFile(customer && customer.address_line1, customer && customer.address_line2);
  const onFile = combined ? combined.street : String((customer && customer.address_line1) || '').trim();
  if (!street || !onFile || !sameHouseNumberStreet(street, onFile)) return false;
  const zip5 = (v) => (String(v || '').match(/\d{5}/) || [''])[0];
  const cityKey = (v) => String(v || '').toLowerCase().replace(/[^a-z]/g, '');
  // A ZIP or city contradicts only when both sides have one.
  const differ = (key, a, b) => Boolean(key(a) && key(b)) && key(a) !== key(b);
  if (differ(zip5, stated.postal_code, customer.zip) || differ(cityKey, stated.city, customer.city)) return false;
  const statedUnitText = stated.street_line_2 || stated.unit || unitAnywhereOnLine(street);
  if (combined) return statedUnitFits(combined, statedUnitText);
  const unitKey = (v) => String(v || '').toLowerCase().replace(/\b(apartment|apt|unit|suite|ste|number|no|bldg|building|lot|#)\b/g, '').replace(/[^a-z0-9]/g, '');
  const statedUnit = unitKey(statedUnitText);
  return !statedUnit || statedUnit === unitKey(customer.address_line2 || unitAnywhereOnLine(onFile));
}

// The caller's own account: how far from the call a visit or a new record still counts, and
// how many accounts a first-name basis may find before it stops being evidence.
const RECENT_DAYS = 14;
const MAX_OWN_CANDIDATES = 3;
const OWN_VISIT_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site', 'completed'];
const OWN_ACCOUNT_REASONS = {
  caller_full_name: 'An account carries this caller\'s exact name under another phone number. Confirm it is the same person, then link the call. A customer record may exist under the caller: merge it on the Duplicates page.',
  caller_first_name_recent_visit: 'An account with this caller\'s first name has a visit on the calendar close to this call. Confirm it is the same household, then link the call.',
  contact_phone_on_account: 'The caller gave a phone number for another person, and an account carries that number. Confirm the caller is calling for this account, then link the call. A lead or customer record may exist under the caller: merge it on the Duplicates page.',
  callback_spoken_number: 'The office called this voicemail back on the number it came from, but the caller had said another number to call. An account has that number as its main phone, under the same first name. Anyone can say any number in a voicemail, so nothing was linked or sent. Confirm it is the same person, then link the call.',
  stated_address_on_account: 'The caller gave the address of an existing account and called from a number no account carries. Add them as a contact on that account (this also links the call), or choose New customer if they are a different household. Nothing is sent to them.',
  caller_first_name_city_recent: 'The caller gave a first name only. An account created in the last two weeks has that first name in the same city. Confirm it is the same person, then link the call. A customer record may exist under the caller: merge it on the Duplicates page.',
};

const CARD_REASON = 'Confirm, then link the call to this account. A customer record and visit may exist under the caller: move the visit to the account holder when you link.';

const CARD_REASON_CODE = 'family_account_candidates';
const RETIRE_RULE = 'family_suggestion_gone';
const RETIRE_NOTE = 'Superseded: a reprocess no longer finds an account to suggest for this caller.';

/**
 * The accounts a family caller's words point at, from the extraction alone: { holder, more_accounts,
 * candidates } or null. Pure of call state, so a reprocess can tell "the suggestion is gone" from
 * "this pass created a customer for the caller".
 */
async function matchFamilyAccounts({
  call, extracted, v2CanonicalExtraction, statedAddress, isOutbound = false, conn = db,
}) {
  if (isOutbound || extracted.is_voicemail) return null;
  const holder = pickNamedAccountHolder({
    callerRelationship: v2CanonicalExtraction?.caller?.relationship_to_property,
    caller: { first_name: extracted.first_name, last_name: extracted.last_name },
    secondaryContacts: [canonicalV2Secondary(v2CanonicalExtraction), ...mapSecondaryContactsToLegacy(v2CanonicalExtraction?.secondary_contacts)].filter(Boolean),
  });
  if (!holder) return null;
  // One more than the card lists, so a truncated list can say so.
  const found = await findLiveCustomersByFullName(conn, holder, { limit: MAX_CANDIDATES + 1 });
  if (!found.length) return null;
  return {
    holder,
    more_accounts: found.length > MAX_CANDIDATES,
    candidates: found.slice(0, MAX_CANDIDATES).map((m) => ({
      id: String(m.id),
      name: displayName(m),
      city: m.city || null,
      address_matches: statedAddressCorroborates(statedAddress, m),
    })),
  };
}

const squashSql = (col) => `lower(btrim(regexp_replace(COALESCE(${col}, ''), '\\s+', ' ', 'g')))`;
const ownCandidate = (m) => ({ id: String(m.id), name: displayName(m), city: m.city || null, address_matches: false });

// Basis 2: customers with this first name (active, not soft-deleted; any stage, because a booked
// customer can still sit at a lead stage and the visit is the evidence) who have a visit on the
// calendar within RECENT_DAYS days of the call.
function findByFirstNameAndRecentVisit(conn, first, callAt, limit) {
  // scheduled_date is an Eastern calendar date: count the days in ET, from the call's ET day.
  const from = etDateString(addETDays(callAt, -RECENT_DAYS));
  const to = etDateString(addETDays(callAt, RECENT_DAYS));
  return conn('customers as cu')
    .where('cu.active', true)
    .whereNull('cu.deleted_at')
    .whereRaw(`${squashSql('cu.first_name')} = ?`, [first])
    .whereExists(function recentVisit() {
      this.select(conn.raw('1')).from('scheduled_services as s')
        .whereRaw('s.customer_id = cu.id')
        .whereIn('s.status', OWN_VISIT_STATUSES)
        .whereRaw('s.scheduled_date BETWEEN ?::date AND ?::date', [from, to]);
    })
    .orderBy('cu.created_at', 'asc').orderBy('cu.id', 'asc').limit(limit)
    .select('cu.id', 'cu.first_name', 'cu.last_name', 'cu.city');
}

// Basis 3: customers with this first name and a last name on file, in the stated city, whose
// record was created within RECENT_DAYS days before the call.
function findByFirstNameCityRecent(conn, first, city, callAt, limit) {
  const from = new Date(callAt.getTime() - RECENT_DAYS * 86400000);
  return conn('customers')
    .where('active', true)
    .whereNull('deleted_at')
    .whereRaw(`${squashSql('first_name')} = ?`, [first])
    .whereRaw(`${squashSql('city')} = ?`, [city])
    .whereRaw(`btrim(COALESCE(last_name, '')) <> ''`)
    .where('created_at', '<', callAt)
    .where('created_at', '>=', from)
    .orderBy('created_at', 'asc').orderBy('id', 'asc').limit(limit)
    .select('id', 'first_name', 'last_name', 'city');
}

/**
 * The account the CALLER looks like (see the module comment): { basis, candidates, more_accounts }
 * or null. Read-only. The customer this very call created for the caller is never its own match.
 */
async function matchCallerOwnAccounts({ call, extracted, v2CanonicalExtraction, statedAddress, isOutbound = false, conn = db }) {
  if (isOutbound || extracted.is_voicemail) return null;
  const first = normName(extracted.first_name);
  if (!first) return null;
  const last = normName(extracted.last_name);
  const own = createdCustomerId(call);
  const others = (rows) => rows.filter((r) => String(r.id) !== own && String(r.id) !== String(call.customer_id || ''));
  const callAt = call.created_at ? new Date(call.created_at) : null;
  const dated = callAt && !Number.isNaN(callAt.getTime());
  const limit = MAX_OWN_CANDIDATES + 2; // room for the call's own record plus one over the cap

  if (last) {
    const found = others(await findLiveCustomersByFullName(conn, { first_name: first, last_name: last }, { limit: MAX_CANDIDATES + 2 }));
    if (found.length) {
      return { basis: 'caller_full_name', more_accounts: found.length > MAX_CANDIDATES, candidates: found.slice(0, MAX_CANDIDATES).map(ownCandidate) };
    }
  }
  const firstNameBasis = (basis, rows) => {
    const found = others(rows);
    return found.length && found.length <= MAX_OWN_CANDIDATES ? { basis, more_accounts: false, candidates: found.map(ownCandidate) } : null;
  };
  const nature = String(v2CanonicalExtraction?.call_nature || '');
  if (dated && nature.startsWith('existing_customer')) {
    const byVisit = firstNameBasis('caller_first_name_recent_visit', await findByFirstNameAndRecentVisit(conn, first, callAt, limit));
    if (byVisit) return byVisit;
  }
  // The city as SPOKEN on the call (statedAddress, frozen before address validation): the merged
  // record's city can be one Google filled in or corrected, which nobody said.
  const city = normName(statedAddress && statedAddress.city);
  if (dated && !last && city) {
    return firstNameBasis('caller_first_name_city_recent', await findByFirstNameCityRecent(conn, first, city, callAt, limit));
  }
  return null;
}

// The numbers the caller gave for OTHER people: [{ phone, forms }], one per distinct number.
// - The second people are the canonical contact plus the entries AFTER the mirror slot: a mirror
//   that conflicts with the canonical contact is the identity canonicalV2Secondary rejected.
// - `forms` are the complete digit strings that identify the number (phoneMatchDigits): a NANP
//   number in both stored forms, an international number as its full digits only, so it can never
//   match a US account on its last ten digits.
// - Only the line the call arrived on is the caller's own. The spoken callback number is not
//   excluded: a known model slip copies the other person's number into it.
// Pure.
function contactPhones({ call, v2CanonicalExtraction }) {
  const callerKey = phoneIdentityKey(call && call.from_phone);
  const list = Array.isArray(v2CanonicalExtraction?.secondary_contacts) ? v2CanonicalExtraction.secondary_contacts : [];
  const contacts = [canonicalV2Secondary(v2CanonicalExtraction), ...mapSecondaryContactsToLegacy(list.slice(1))].filter(Boolean);
  const byKey = new Map();
  for (const contact of contacts) {
    const forms = phoneMatchDigits(contact.phone);
    const key = phoneIdentityKey(contact.phone);
    if (!forms.length || !key || key === callerKey || byKey.has(key)) continue;
    byKey.set(key, { phone: String(contact.phone).trim(), forms });
  }
  return [...byKey.values()];
}

const phoneDigitsSql = (col) => `regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g')`;

// Active, not soft-deleted customers whose own phone or secondary phone is one of the digit forms.
function findCustomersByOwnPhone(conn, forms, limit) {
  const marks = forms.map(() => '?').join(', ');
  return conn('customers')
    .where('active', true)
    .whereNull('deleted_at')
    .whereRaw(`(${phoneDigitsSql('phone')} IN (${marks}) OR ${phoneDigitsSql('secondary_phone')} IN (${marks}))`, [...forms, ...forms])
    .orderBy('created_at', 'asc').orderBy('id', 'asc').limit(limit)
    .select('id', 'first_name', 'last_name', 'city', 'address_line1', 'address_line2', 'zip', 'phone', 'secondary_phone');
}

/**
 * The account a number the caller gave for another person belongs to (see the module comment):
 * { basis, candidates, more_accounts, contact_phones } or null. Each candidate carries the spoken
 * number that matched it (matched_phone), so staff can check the evidence. Read-only.
 */
async function matchContactPhoneAccounts({ call, extracted, v2CanonicalExtraction, statedAddress, isOutbound = false, conn = db }) {
  if (isOutbound || extracted.is_voicemail) return null;
  const phones = contactPhones({ call, v2CanonicalExtraction });
  if (!phones.length) return null;
  const own = createdCustomerId(call);
  const found = (await findCustomersByOwnPhone(conn, phones.flatMap((p) => p.forms), MAX_OWN_CANDIDATES + 2))
    .filter((r) => String(r.id) !== own && String(r.id) !== String(call.customer_id || ''));
  if (!found.length || found.length > MAX_OWN_CANDIDATES) return null;
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const matchedPhone = (row) => (phones.find((p) => p.forms.includes(digits(row.phone)) || p.forms.includes(digits(row.secondary_phone))) || {}).phone || null;
  const candidates = found.map((m) => ({ ...ownCandidate(m), address_matches: statedAddressCorroborates(statedAddress, m), matched_phone: matchedPhone(m) }));
  return {
    basis: 'contact_phone_on_account',
    more_accounts: false,
    contact_phones: [...new Set(candidates.map((c) => c.matched_phone).filter(Boolean))],
    candidates,
  };
}

// The roles a service-contact slot may be given from the card (the persisted schema's relationship values a
// person at someone else's home can hold). The call's own relationship is the default; anything else is 'other'.
const ATTACH_ROLES = ['family_member', 'spouse_partner', 'tenant', 'landlord', 'home_buyer', 'home_seller', 'property_manager', 'real_estate_agent', 'other'];
const STATED_ADDRESS_SKIPPED_NATURES = new Set(['job_applicant', 'vendor_or_partner']);

async function queryLiveAddressCandidates(conn, house) {
  const pattern = `(^|[^0-9])${house}([^0-9]|$)`;
  const custQuery = conn('customers')
    .modify(whereLiveCustomer)
    // Digit-bounded anywhere in the line: a legacy unit-first line ("Apt 4B 100 Example Loop") carries the house number
    // after the unit.
    .whereRaw('address_line1 ~ ?', [pattern])
    .orderBy('created_at', 'asc').orderBy('id', 'asc').limit(500)
    .select('id', 'first_name', 'last_name', 'city', 'address_line1', 'address_line2', 'zip');
  if (!require('../config/feature-gates').callCrmAddressLinkLive()) return custQuery;
  const [custRows, propRows] = await Promise.all([
    custQuery,
    conn('customer_properties as cp')
      .join('customers as cu', 'cu.id', 'cp.customer_id')
      .where('cp.active', true)
      .where('cu.active', true)
      .whereNull('cu.deleted_at')
      .whereIn('cu.pipeline_stage', CUSTOMER_STAGES)
      .whereRaw('cp.address_line1 ~ ?', [pattern])
      .orderBy('cu.created_at', 'asc').orderBy('cu.id', 'asc').limit(500)
      .select('cu.id', 'cu.first_name', 'cu.last_name', 'cp.city', 'cp.address_line1', 'cp.address_line2', 'cp.zip'),
  ]);
  return [...custRows, ...propRows];
}

function dedupeStatedAddressRows(rows, { excludedIds, stated, placeAgrees }) {
  const seenIds = new Set();
  return rows.filter((r) => {
    const id = String(r.id);
    if (seenIds.has(id) || excludedIds.has(id)) return false;
    if (!statedAddressCorroborates(stated, r) || !placeAgrees(r)) return false;
    seenIds.add(id);
    return true;
  });
}

/**
 * Basis stated_address_on_account: live accounts at the street address the caller
 * stated, from the extraction alone. { basis, candidates, more_accounts, attach } or null. `attach` is what the Attach
 * action files (name, number, role). Never one of this pass's own customer or the call's linked one.
 */
async function matchStatedAddressAccounts({ call, extracted, v2CanonicalExtraction, statedAddress, isOutbound = false, phone = null, conn = db }) {
  const text = (v) => String(v ?? '').trim();
  const stated = { ...statedAddress };
  const callerFirst = text(extracted.first_name);
  const street = text(stated.street_line_1);
  // The house number; sameHouseNumberStreet below judges the whole line, so a bare number is enough to narrow the query.
  const house = (street.match(/\d+/) || [])[0];
  const skip = [
    isOutbound, extracted.is_voicemail,
    STATED_ADDRESS_SKIPPED_NATURES.has(text(v2CanonicalExtraction?.call_nature)), !callerFirst, !house,
  ];
  if (skip.some(Boolean)) return null;
  const own = createdCustomerId(call);
  // The stated place must AGREE with the account on ZIP or city (statedAddressCorroborates only rejects a disagreement).
  const zipKey = (v) => text(v).replace(/\D/g, '').slice(0, 5);
  const cityKey = (v) => text(v).toLowerCase().replace(/[^a-z]/g, '');
  const placeAgrees = (c) => [[stated.postal_code, c.zip, zipKey], [stated.city, c.city, cityKey]].some(([a, b, key]) => key(a) && key(a) === key(b));
  const rows = await queryLiveAddressCandidates(conn, house);
  const found = dedupeStatedAddressRows(rows, {
    excludedIds: new Set([own, text(call.customer_id)].filter(Boolean)),
    stated,
    placeAgrees,
  });
  if (!found.length || found.length > MAX_OWN_CANDIDATES) return null;
  const relationship = text(v2CanonicalExtraction?.caller?.relationship_to_property).toLowerCase();
  return {
    basis: 'stated_address_on_account',
    more_accounts: false,
    candidates: found.map((m) => ({ ...ownCandidate(m), address_matches: true })),
    attach: {
      // Shown on the card as the question the office answers; the screen holds no copy of the wording.
      question: `${[extracted.first_name, extracted.last_name].map(text).filter(Boolean).join(' ') || 'The caller'} called about ${found.length === 1 ? `${displayName(found[0])}'s` : "an existing account's"} home. Add as a contact?`,
      caller_first_name: callerFirst,
      caller_last_name: text(extracted.last_name) || null,
      caller_role: ATTACH_ROLES.includes(relationship) ? relationship : 'other',
      contact_phone: phone || call.from_phone || null,
    },
  };
}

// What the card suggests for this call: the family rule first, then a number the caller gave for
// another person, else the caller's own account.
/**
 * An office callback's voicemail number: the OUTBOUND callback dialed
 * the voicemail's caller ID, but the voicemail said another number to call, and exactly one live account
 * has that number as its PRIMARY phone under the same first name. The rules live in
 * findCustomerViaCallbackSpokenNumber (admin callback of an inbound voicemail from the dialed number,
 * no operator link, number not a near miss of the dialed one). Read-only.
 */
async function matchCallbackSpokenNumberAccount({ call, extracted, statedAddress, phone = null, contactLookupOpts = {}, conn = db }) {
  let override = null;
  try {
    const meta = typeof call.metadata === 'string' ? JSON.parse(call.metadata) : (call.metadata || {});
    override = meta && meta.customer_link_override;
  } catch { override = null; }
  const customerLinkOverride = override && typeof override === 'object' && 'customer_id' in override ? override : null;
  const processor = require('./call-recording-processor');
  const found = await processor.findCustomerViaCallbackSpokenNumber(call, extracted, { db: conn, customerLinkOverride });
  if (!found) return null;
  // Only while the pass's normal lookup on the contact number finds nobody: once that number links a
  // customer, or is an ambiguous shared number, the suggestion is moot and an OPEN card for it retires
  // (the same lookup with the same address inputs the pass runs first; this runs for open cards too,
  // which skip the known-number check suggestFamilyAccounts applies to new ones).
  if (phone) {
    const ambiguity = {};
    const normal = await processor.findCustomerForCallContact(phone, extracted, { ...contactLookupOpts, db: conn, multiMatchOut: ambiguity });
    if (normal || ambiguity.candidates) return null;
  }
  return {
    basis: 'callback_spoken_number',
    more_accounts: false,
    contact_phones: [found.phone],
    candidates: [{ ...ownCandidate(found), address_matches: statedAddressCorroborates(statedAddress, found), matched_phone: found.phone }],
  };
}

async function matchSuggestedAccounts(args) {
  return (await matchFamilyAccounts(args)) || (await matchContactPhoneAccounts(args))
    || (await matchCallbackSpokenNumberAccount(args)) || (await matchCallerOwnAccounts(args)) || matchStatedAddressAccounts(args);
}

/**
 * The suggestion that earns a NEW card: the match, plus the call state. No card for a call already linked
 * (an operator's link, or this pass's own customer for the caller) or for a number some live account
 * already knows (the canonical known-caller lookup, for every number the caller used).
 */
async function suggestFamilyAccounts({ phones = [], ...args }) {
  const match = await matchSuggestedAccounts(args);
  const own = createdCustomerId(args.call);
  const linkedElsewhere = args.call.customer_id && String(args.call.customer_id) !== own;
  if (!match || linkedElsewhere) return null;
  // The customer THIS call created for the caller (an earlier pass) carries the caller's own number; it
  // must not hide the suggestion on a reprocess of the same call.
  const knownElsewhere = own ? (table) => (args.conn || db)(table).whereNot('id', own) : (args.conn || db);
  // A spoken number that IS this basis's evidence is not "the caller's number an account already
  // knows" (the model can copy it into the caller's callback slot). The line the call arrived on
  // is always checked.
  const evidence = new Set((match.contact_phones || []).map(phoneIdentityKey));
  const arrivedOn = phoneIdentityKey(args.call.from_phone);
  for (const phone of phones) {
    const key = phoneIdentityKey(phone);
    if (evidence.has(key) && key !== arrivedOn) continue;
    if (await findKnownCallerCustomer(knownElsewhere, phone, ['id'])) return null;
  }
  return match;
}

// The customer a processing pass created from this very call (the call-creation provenance stamp).
function createdCustomerId(call) {
  try {
    const raw = call && call.metadata;
    return String(((typeof raw === 'string' ? JSON.parse(raw) : raw) || {}).created_customer_id || '');
  } catch {
    return '';
  }
}

function cardPayload({ suggestion, extracted, call, phone }) {
  return {
    account_holder_name: suggestion.holder ? displayName(suggestion.holder) : null,
    // Set only for a suggestion of the caller's OWN account (matchCallerOwnAccounts).
    match_basis: suggestion.basis || null,
    // Set only for contact_phone_on_account: the spoken number(s) an account carries.
    matched_contact_phones: suggestion.contact_phones || null,
    caller_name: [extracted.first_name, extracted.last_name].filter(Boolean).join(' ') || null,
    // On an office callback the call's own line is ours, not the caller's.
    caller_phone: suggestion.basis === 'callback_spoken_number' ? null : call.from_phone || null,
    // The callback basis shows the number the office actually dialed (the resolved contact phone can be
    // the spoken number).
    caller_callback_phone: suggestion.basis === 'callback_spoken_number'
      ? call.to_phone || null
      : (phone && phone !== call.from_phone ? phone : null),
    holder_candidates: suggestion.candidates,
    more_accounts: suggestion.more_accounts,
    customer_ids: suggestion.candidates.map((c) => c.id),
    reason: suggestion.basis ? OWN_ACCOUNT_REASONS[suggestion.basis] : CARD_REASON,
    // Set only for stated_address_on_account: what the Attach action files as the account's contact.
    ...(suggestion.attach || {}),
  };
}

// An operator already closed this call's card (resolved or dismissed by hand: the triage transitions stamp
// resolution_source 'human'): a reprocess must not reopen it. A card the sweep below retired ('auto'), or
// one a recording swap closed (no source), is not an operator's decision, so the suggestion comes back.
async function operatorClosedCard(trx, callLogId) {
  const row = await trx('triage_items')
    .where({ call_log_id: callLogId, reason_code: CARD_REASON_CODE })
    .whereIn('status', ['resolved', 'dismissed'])
    .where({ resolution_source: 'human' })
    .first('id');
  return Boolean(row);
}

async function retireOpenCard(trx, callLogId) {
  const now = new Date();
  const retired = await trx('triage_items')
    .where({ call_log_id: callLogId, reason_code: CARD_REASON_CODE, status: 'open' })
    .update({
      status: 'dismissed', resolution_source: 'auto', resolution_rule: RETIRE_RULE, resolution_note: RETIRE_NOTE, resolved_at: now, updated_at: now,
    });
  if (retired) await syncCallReviewStatus(trx, callLogId, 'dismissed');
}

/**
 * Retire this call's OPEN card when it carries the callback_spoken_number basis. The pass files the card
 * before its authoritative contact-number lookup (Step 3), in separate transactions: when that lookup then
 * links the call (the dialed number gained an owner meanwhile) or finds a shared number, the card would stay
 * open recommending a relink that conflicts with the call's link. Same lock and token fence as the filer;
 * other bases and an in_progress card are never touched. Fail-open: an error leaves the card as it was.
 */
async function retireCallbackSpokenNumberCard({ callLogId, procToken = null, conn = db }) {
  try {
    await conn.transaction(async (trx) => {
      await lockTriageCall(trx, callLogId);
      if (procToken && !(await trx('call_log').where({ id: callLogId, processing_token: procToken }).forUpdate().first('id'))) return;
      const open = await trx('triage_items')
        .where({ call_log_id: callLogId, reason_code: CARD_REASON_CODE, status: 'open' })
        .whereRaw("payload->>'match_basis' = 'callback_spoken_number'")
        .first('id');
      if (open) await retireOpenCard(trx, callLogId);
    });
  } catch (e) {
    logger.warn(`[call-family-link] callback card retire skipped for call ${callLogId}: ${e.code || e.name || 'error'}`);
  }
}

/**
 * File, refresh or retire the card for one processed call (derived purely from the extraction, so a
 * reprocess keeps it true). Runs under the per-call triage lock and the processing-token fence; an
 * in_progress card (an operator is on it) is never touched. Fail-open: an error leaves the call exactly as
 * it was.
 */
async function fileFamilyAccountCard({
  call, procToken = null, extracted, v2CanonicalExtraction, statedAddress, phone, isOutbound, contactLookupOpts = {}, report = null, conn = db,
}) {
  try {
    let suggestion = null;
    await conn.transaction(async (trx) => {
      await lockTriageCall(trx, call.id);
      if (procToken && !(await trx('call_log').where({ id: call.id, processing_token: procToken }).forUpdate().first('id'))) return;
      const args = { call, extracted, v2CanonicalExtraction, statedAddress, isOutbound, phone, contactLookupOpts, conn: trx };
      const match = await matchSuggestedAccounts(args);
      const open = await trx('triage_items').where({ call_log_id: call.id, reason_code: CARD_REASON_CODE, status: 'open' }).first('id');
      if (!match) {
        if (open) await retireOpenCard(trx, call.id);
        return;
      }
      if (!open && !(await suggestFamilyAccounts({ ...args, phones: [phone, call.from_phone] }))) return;
      if (!open && await operatorClosedCard(trx, call.id)) return;
      suggestion = match;
      const { buildTriageItem } = require('./call-routing-gates');
      const item = buildTriageItem({
        callLogId: call.id,
        flag: CARD_REASON_CODE,
        extraction: v2CanonicalExtraction || undefined,
        severity: 'advisory',
        extraPayload: cardPayload({ suggestion: match, extracted, call, phone }),
      });
      await trx('triage_items')
        .insert(item)
        .onConflict(trx.raw("(call_log_id, reason_code) WHERE status IN ('open', 'in_progress')"))
        .merge({ payload: item.payload, updated_at: new Date() })
        .where('triage_items.status', 'open');
      // The call counts as review-open while this card is open (nothing else in the pass opens it).
      await syncCallReviewStatus(trx, call.id);
    });
    // The card is durable (filed, refreshed, or already in an operator's hands): say which basis it carries.
    if (report && suggestion) report.filed = suggestion.basis || 'family';
    return suggestion;
  } catch (e) {
    // `report` lets a caller that must not proceed on a lost card (the callback basis) tell a failed write
    // from "no card owed".
    if (report) report.failed = e.code || e.name || 'error';
    logger.warn(`[call-family-link] card skipped for call ${call.id}: ${e.code || e.name || 'error'}`);
    return null;
  }
}

module.exports = {
  HOLDER_ROLES,
  MAX_CANDIDATES,
  CARD_REASON,
  normName,
  fullNameKey,
  displayName,
  pickNamedAccountHolder,
  findLiveCustomersByFullName,
  statedAddressCorroborates,
  RETIRE_RULE,
  matchFamilyAccounts,
  matchCallerOwnAccounts,
  matchContactPhoneAccounts,
  matchCallbackSpokenNumberAccount,
  matchStatedAddressAccounts,
  ATTACH_ROLES,
  contactPhones,
  RECENT_DAYS,
  MAX_OWN_CANDIDATES,
  OWN_ACCOUNT_REASONS,
  suggestFamilyAccounts,
  operatorClosedCard,
  fileFamilyAccountCard,
  retireCallbackSpokenNumberCard,
};
