'use strict';

// Household contact SMS attribution (Part 1, owner 2026-12-14, always on, $0).
// Display-only lookup when an inbound SMS sender matches 0 primary customers.phone
// rows and exactly 1 live customer via secondary_phone or a non-agent
// service_contact*_phone slot. Leaves conversations.customer_id and webhook
// handlers untouched.

const { KNOWN_CALLER_PHONE_COLS, customerPhoneLookupKey } = require('../utils/known-caller-phone');
const { SERVICE_CONTACT_SLOTS, unconsentedSlotPhoneKeys } = require('./customer-contact');

const AGENT_SLOT_ROLES = new Set([
  'real_estate_agent', 'realtor', 'property_manager', 'builder', 'contractor', 'lender', 'title_agent',
]);
const CUSTOMER_LINK_COLS = [
  'id', 'first_name', 'last_name', 'phone', 'secondary_phone', 'secondary_contact_name',
  'service_contact_name', 'service_contact_phone', 'service_contact_email', 'service_contact_role',
  'service_contact2_name', 'service_contact2_phone', 'service_contact2_email', 'service_contact2_role',
  'service_contact3_name', 'service_contact3_phone', 'service_contact3_email', 'service_contact3_role',
  'service_contacts_consent_at', 'service_preferences',
];

function parsePrefs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
}
const fullNameOf = (row) => [row?.first_name, row?.last_name].map((s) => String(s || '').trim()).filter(Boolean).join(' ');
const normWord = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const phoneKeysForQuery = (key) => (key.length === 10 ? [key, `1${key}`] : [key]);

function isConfirmedOfficeSlot(prefs, key) {
  const list = Array.isArray(prefs.office_confirmed_slot_phones) ? prefs.office_confirmed_slot_phones : [];
  return list.some((e) => e && e.phone_key === key && Boolean(e.by && e.at));
}
function isAutoLinkedSmsSlot(prefs, key) {
  const list = Array.isArray(prefs.auto_linked_sms_slot_phones) ? prefs.auto_linked_sms_slot_phones : [];
  return list.some((e) => e && e.phone_key === key);
}

function matchedExtraContactOnRow(row, key) {
  const prefs = parsePrefs(row.service_preferences);
  const unconsented = unconsentedSlotPhoneKeys(row);
  for (let i = 0; i < SERVICE_CONTACT_SLOTS.length; i += 1) {
    const slot = SERVICE_CONTACT_SLOTS[i];
    if (customerPhoneLookupKey(row[slot.phone]) !== key) continue;
    const role = String(row[slot.roleCol] || '').trim().toLowerCase() || null;
    if (role && AGENT_SLOT_ROLES.has(role)) return null;
    return {
      slotKind: slot.role, slotIndex: i,
      contactName: String(row[slot.name] || '').trim() || null,
      slotRole: role,
      autoLinked: isAutoLinkedSmsSlot(prefs, key) && !isConfirmedOfficeSlot(prefs, key),
      visitTextsEnabled: Boolean(row.service_contacts_consent_at && !unconsented.has(key)),
    };
  }
  if (customerPhoneLookupKey(row.secondary_phone) !== key) return null;
  return {
    slotKind: 'secondary_phone', slotIndex: -1,
    contactName: String(row.secondary_contact_name || '').trim() || null,
    slotRole: 'secondary', autoLinked: false, visitTextsEnabled: false,
  };
}

function formatHouseholdDisplayLabel(contactName, holderName) {
  const holder = String(holderName || '').trim();
  const contact = String(contactName || '').trim();
  if (!holder) return contact || null;
  if (!contact || normWord(contact) === normWord(holder)) return `${holder} (Household)`;
  return `${contact} (${holder})`;
}

async function queryCustomersByAllPhoneCols(dbLike, key, limit = 2) {
  const keys = phoneKeysForQuery(key);
  const ph = keys.map(() => '?').join(', ');
  const frag = KNOWN_CALLER_PHONE_COLS.map((c) => `regexp_replace(COALESCE(${c}, ''), '[^0-9]', '', 'g') IN (${ph})`).join(' OR ');
  return dbLike('customers').select(CUSTOMER_LINK_COLS).whereNull('deleted_at')
    .whereRaw(`(${frag})`, KNOWN_CALLER_PHONE_COLS.flatMap(() => keys)).limit(limit);
}

async function resolveSavedHouseholdSmsContact(dbLike, phone) {
  const key = customerPhoneLookupKey(phone);
  if (!key || key.length < 10) return null;
  const rows = await queryCustomersByAllPhoneCols(dbLike, key, 2);
  if (rows.length !== 1) return null;
  const row = rows[0];
  if (customerPhoneLookupKey(row.phone) === key) return null;
  const match = matchedExtraContactOnRow(row, key);
  if (!match) return null;
  const holderName = fullNameOf(row);
  return {
    customer: row, customerId: row.id, customerName: holderName,
    contactName: match.contactName, slotKind: match.slotKind, slotIndex: match.slotIndex,
    slotRole: match.slotRole, autoLinked: match.autoLinked, visitTextsEnabled: match.visitTextsEnabled,
    displayLabel: formatHouseholdDisplayLabel(match.contactName, holderName),
  };
}

function nonAgentCustomerHouseholdPhones(row) {
  const phones = row.secondary_phone ? [row.secondary_phone] : [];
  for (const slot of SERVICE_CONTACT_SLOTS) {
    const role = String(row[slot.roleCol] || '').trim().toLowerCase();
    if (row[slot.phone] && !AGENT_SLOT_ROLES.has(role)) phones.push(row[slot.phone]);
  }
  return phones;
}

async function listUniqueHouseholdPhonesForCustomer(dbLike, customerId) {
  const row = await dbLike('customers').where({ id: customerId }).whereNull('deleted_at').first(CUSTOMER_LINK_COLS);
  if (!row) return [];
  const primaryKey = customerPhoneLookupKey(row.phone);
  const unique = [];
  const seen = new Set();
  for (const phone of nonAgentCustomerHouseholdPhones(row)) {
    const key = customerPhoneLookupKey(phone);
    if (!key || key.length < 10 || key === primaryKey || seen.has(key)) continue;
    seen.add(key);
    const owners = await queryCustomersByAllPhoneCols(dbLike, key, 2);
    if (owners.length === 1 && String(owners[0].id) === String(customerId)) unique.push(phone);
  }
  return unique;
}

module.exports = {
  AGENT_SLOT_ROLES,
  resolveSavedHouseholdSmsContact,
  listUniqueHouseholdPhonesForCustomer,
  _private: { formatHouseholdDisplayLabel, isAutoLinkedSmsSlot, isConfirmedOfficeSlot },
};
