'use strict';

// Household contact SMS attribution (Part 1, owner 2026-12-14, always on, $0).
// Display-only lookup when an inbound SMS sender matches 0 primary customers.phone
// rows and exactly 1 live customer via secondary_phone or a non-agent
// service_contact*_phone slot. Uses canonical phoneIdentityKey / phoneMatchDigits
// so international senders never collide with US customers. Leaves conversations,
// webhook handlers, voice screening, and portal login untouched.

const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
const { phoneIdentityKey, phoneMatchDigits } = require('../utils/phone');
const { SERVICE_CONTACT_SLOTS } = require('./customer-contact');

const AGENT_SLOT_ROLES = new Set([
  'real_estate_agent', 'realtor', 'property_manager', 'builder', 'contractor', 'lender', 'title_agent',
]);
const CUSTOMER_LINK_COLS = [
  'id', 'first_name', 'last_name', 'phone', 'secondary_phone', 'secondary_contact_name',
  'service_contact_name', 'service_contact_phone', 'service_contact_role',
  'service_contact2_name', 'service_contact2_phone', 'service_contact2_role',
  'service_contact3_name', 'service_contact3_phone', 'service_contact3_role',
  'service_preferences',
];

function parsePrefs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
}
const fullNameOf = (row) => [row?.first_name, row?.last_name].map((s) => String(s || '').trim()).filter(Boolean).join(' ');
const normWord = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function isConfirmedOfficeSlot(prefs, key) {
  const list = Array.isArray(prefs.office_confirmed_slot_phones) ? prefs.office_confirmed_slot_phones : [];
  return list.some((e) => e && phoneIdentityKey(e.phone_key) === key && Boolean(e.by && e.at));
}
function isAutoLinkedSmsSlot(prefs, key) {
  const list = Array.isArray(prefs.auto_linked_sms_slot_phones) ? prefs.auto_linked_sms_slot_phones : [];
  return list.some((e) => e && phoneIdentityKey(e.phone_key) === key);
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

function matchedExtraContactOnRow(row, key) {
  if (!key || phoneIdentityKey(row.phone) === key || hasAgentSlotForKey(row, key)) return null;
  const prefs = parsePrefs(row.service_preferences);
  for (let i = 0; i < SERVICE_CONTACT_SLOTS.length; i += 1) {
    const slot = SERVICE_CONTACT_SLOTS[i];
    if (phoneIdentityKey(row[slot.phone]) !== key) continue;
    const role = String(row[slot.roleCol] || '').trim().toLowerCase() || null;
    return {
      slotKind: slot.role, slotIndex: i,
      contactName: String(row[slot.name] || '').trim() || null,
      slotRole: role,
      autoLinked: isAutoLinkedSmsSlot(prefs, key) && !isConfirmedOfficeSlot(prefs, key),
    };
  }
  if (phoneIdentityKey(row.secondary_phone) !== key) return null;
  return {
    slotKind: 'secondary_phone', slotIndex: -1,
    contactName: String(row.secondary_contact_name || '').trim() || null,
    slotRole: 'secondary', autoLinked: false,
  };
}

function formatHouseholdDisplayLabel(contactName, holderName) {
  const holder = String(holderName || '').trim();
  const contact = String(contactName || '').trim();
  if (!holder) return contact || null;
  if (!contact || normWord(contact) === normWord(holder)) return `${holder} (Household)`;
  return `${contact} (${holder})`;
}

async function queryCustomersByAllPhoneDigits(dbLike, digitVariants, limit = null) {
  const variants = [...new Set((digitVariants || []).filter(Boolean))];
  if (!variants.length) return [];
  const frag = KNOWN_CALLER_PHONE_COLS
    .map((c) => `regexp_replace(COALESCE(${c}, ''), '[^0-9]', '', 'g') = ANY(?::text[])`)
    .join(' OR ');
  let q = dbLike('customers').select(CUSTOMER_LINK_COLS).whereNull('deleted_at')
    .whereRaw(`(${frag})`, KNOWN_CALLER_PHONE_COLS.map(() => variants));
  if (limit) q = q.limit(limit);
  return q;
}

function indexOwnersByPhoneKey(rows, wantedKeys) {
  const ownersByKey = new Map();
  for (const row of rows || []) {
    const rowKeys = new Set(KNOWN_CALLER_PHONE_COLS.map((c) => phoneIdentityKey(row[c])).filter(Boolean));
    for (const key of rowKeys) {
      if (!wantedKeys.has(key)) continue;
      if (!ownersByKey.has(key)) ownersByKey.set(key, []);
      ownersByKey.get(key).push(row);
    }
  }
  return ownersByKey;
}

function buildHouseholdContactResult(row, key) {
  const match = matchedExtraContactOnRow(row, key);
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
  const rows = await queryCustomersByAllPhoneDigits(dbLike, allDigits);
  const ownersByKey = indexOwnersByPhoneKey(rows, wantedKeys);
  const out = new Map();
  for (const [key, owners] of ownersByKey.entries()) {
    if (owners.length !== 1) continue;
    const hit = buildHouseholdContactResult(owners[0], key);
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
  const rawPhones = [row.secondary_phone, ...SERVICE_CONTACT_SLOTS.map((s) => row[s.phone])].filter(Boolean);
  for (const phone of rawPhones) {
    const key = phoneIdentityKey(phone);
    if (!key || seen.has(key) || !matchedExtraContactOnRow(row, key)) continue;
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
  const fallbackEntry = initialContact ? fallbackCustomers.get(phoneIdentityKey(initialContact)) : null;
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

module.exports = {
  AGENT_SLOT_ROLES,
  resolveSavedHouseholdSmsContact,
  resolveSavedHouseholdSmsContactsBatch,
  listUniqueHouseholdPhonesForCustomer,
  resolveMessageHouseholdIdentity,
  _private: { formatHouseholdDisplayLabel, isAutoLinkedSmsSlot, isConfirmedOfficeSlot, hasAgentSlotForKey },
};
