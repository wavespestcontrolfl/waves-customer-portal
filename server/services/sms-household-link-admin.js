'use strict';

// Part 3A admin operator controls for household SMS linking ($0/mo, owner 2026-12-14):
// - 1-tap Link / Confirm (promotes auto_linked_sms_contacts into a confirmed
//   service_contact*_phone slot) / Unlink (removes from auto_linked_sms_contacts
//   and/or all matching service_contact*_phone slots + revokes contact sessions/prefs).
// - Never mutates service_contacts_consent_at, login_attested_phone_keys, or
//   conversations.customer_id; honors durable tenantPhoneKeys under lock (deny wins).

const { phoneIdentityKey, phoneMatchDigits, toE164 } = require('../utils/phone');
const { customerPhoneLookupKey } = require('../utils/known-caller-phone');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const {
  SERVICE_CONTACT_SLOTS, contactSlotMayLogIn, phoneKeyOf, unconsentedSlotPhoneKeys,
} = require('./customer-contact');
const { tenantPhoneKeys } = require('./call-visit-recipient');
const hhLink = require('./sms-household-link');

const ALLOWED_NEW_LINK_ROLES = new Set([
  'family_member', 'spouse_partner', 'tenant', 'landlord', 'home_buyer', 'home_seller', 'other',
]);
const HOUSEHOLD_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const normalizeNewRole = (raw) => {
  const role = String(raw || 'family_member').trim().toLowerCase();
  return role === 'spouse' ? 'spouse_partner' : role;
};

const findSlotIndicesByKey = (cust, key) => SERVICE_CONTACT_SLOTS.reduce(
  (acc, s, idx) => (phoneIdentityKey(cust[s.phone]) === key ? [...acc, idx] : acc),
  [],
);
const findFirstEmptySlotIndex = (cust) => SERVICE_CONTACT_SLOTS.findIndex(
  (s) => !String(cust[s.name] || '').trim() && !String(cust[s.phone] || '').trim() && !String(cust[s.email] || '').trim(),
);

function prunePrefKey(prefs, listKey, keepFn) {
  if (!Array.isArray(prefs[listKey])) return;
  const next = prefs[listKey].filter(keepFn);
  if (next.length) prefs[listKey] = next;
  else delete prefs[listKey];
}

function addCanonicalKeyIfMissing(prefs, listKey, key) {
  const list = Array.isArray(prefs[listKey]) ? [...prefs[listKey]] : [];
  if (!list.some((v) => phoneIdentityKey(v) === key)) list.push(key);
  prefs[listKey] = list;
}

function buildOperatorLinkPatch(trx, cust, { slotIdx, isExisting, e164, key, contactName, cleanRole, actorId }) {
  const slot = SERVICE_CONTACT_SLOTS[slotIdx];
  const prefs = { ...hhLink._shared.parsePrefs(cust.service_preferences) };
  const autoEntry = hhLink._shared.autoLinkedContactsOf(prefs).find((e) => phoneIdentityKey(e.phone_key || e.phone) === key);
  prunePrefKey(prefs, 'auto_linked_sms_contacts', (e) => !e || phoneIdentityKey(e.phone_key || e.phone) !== key);
  prunePrefKey(prefs, 'auto_linked_sms_slot_phones', (e) => !e || phoneIdentityKey(e.phone_key) !== key);
  const confirmed = Array.isArray(prefs.office_confirmed_slot_phones) ? [...prefs.office_confirmed_slot_phones] : [];
  if (!confirmed.some((e) => e && phoneIdentityKey(e.phone_key) === key && Boolean(e.by && e.at))) {
    confirmed.push({ phone_key: key, by: String(actorId), at: new Date().toISOString(), source: 'sms_household_confirm' });
  }
  prefs.office_confirmed_slot_phones = confirmed;
  if (!isExisting || !contactSlotMayLogIn(cust, key)) addCanonicalKeyIfMissing(prefs, 'no_login_slot_phone_keys', key);
  const alreadyConsented = isExisting && Boolean(cust.service_contacts_consent_at) && !unconsentedSlotPhoneKeys(cust).has(key);
  if (!alreadyConsented) addCanonicalKeyIfMissing(prefs, 'unconsented_slot_phone_keys', key);
  const resolvedName = String(contactName || cust[slot.name] || autoEntry?.name || '').trim().slice(0, 100) || 'Household Contact';
  return {
    [slot.name]: resolvedName,
    [slot.phone]: e164,
    [slot.roleCol]: cleanRole,
    service_preferences: JSON.stringify(prefs),
    updated_at: trx.fn.now(),
  };
}

async function validateOperatorLinkEligibility(trx, cust, { action, e164, key, customerId }) {
  if (phoneIdentityKey(cust.phone) === key || phoneIdentityKey(cust.secondary_phone) === key) {
    return { ok: false, status: 409, error: 'Phone is already on this account as primary or secondary' };
  }
  const owners = await hhLink._shared.queryCustomersByAllPhoneDigits(trx, phoneMatchDigits(e164), 5, { includeAutoLinked: true });
  if (owners.some((r) => String(r.id) !== String(customerId))) {
    return { ok: false, status: 409, error: 'Phone already belongs to another customer account' };
  }
  if (action === 'link') {
    const bodies = await hhLink._shared.loadRecentThreadBodies(trx, e164, null, null, {
      days: 3650, limit: 6, requireToPhone: false,
    });
    const match = bodies.length
      ? await hhLink.matchHouseholdAccountFromSmsText(trx, { phone: e164, body: bodies[0], recentBodies: bodies.slice(1) })
      : null;
    if (!match || String(match.customerId) !== String(customerId)) {
      return { ok: false, status: 409, error: 'Thread no longer matches this customer account' };
    }
  }
  return null;
}

const findAutoLinkedEntry = (cust, key) => hhLink._shared
  .autoLinkedContactsOf(hhLink._shared.parsePrefs(cust.service_preferences))
  .find((e) => phoneIdentityKey(e.phone_key || e.phone) === key) || null;
const hasAutoLinkedKey = (cust, key) => Boolean(findAutoLinkedEntry(cust, key));
const resolvePendingAutoRole = (autoEntry, requestedRole, isTenant) => {
  const raw = autoEntry?.role ? normalizeNewRole(autoEntry.role) : null;
  const stored = raw && ALLOWED_NEW_LINK_ROLES.has(raw) ? raw : null;
  return (isTenant || stored === 'tenant') ? 'tenant' : (requestedRole || stored || 'family_member');
};

function resolveTargetSlotAndRole(cust, { action, key, requestedRole, isTenant }) {
  if (requestedRole && !ALLOWED_NEW_LINK_ROLES.has(requestedRole)) {
    return { error: { ok: false, status: 400, error: 'Invalid contact role' } };
  }
  const existingIdx = findSlotIndicesByKey(cust, key)[0];
  if (existingIdx !== undefined) {
    const storedRole = String(cust[SERVICE_CONTACT_SLOTS[existingIdx].roleCol] || '').trim();
    return {
      existingIdx,
      slotIdx: existingIdx,
      effectiveRole: isTenant ? 'tenant' : (storedRole || requestedRole || 'family_member'),
    };
  }
  const autoEntry = findAutoLinkedEntry(cust, key);
  if (action === 'confirm' && !autoEntry) {
    return { error: { ok: false, status: 409, error: 'Contact is no longer linked on this account' } };
  }
  const slotIdx = findFirstEmptySlotIndex(cust);
  if (slotIdx < 0) return { error: { ok: false, status: 409, error: 'All 3 service-contact slots are full on this account' } };
  return { existingIdx: -1, slotIdx, effectiveRole: resolvePendingAutoRole(autoEntry, requestedRole, isTenant) };
}

async function operatorLinkHouseholdContact(conn, {
  action = 'link', phone, customerId, contactName, role, actorId = 'admin',
}) {
  const e164 = hhLink._shared.usAutoLinkE164(phone);
  if (!e164 || !customerId) return { ok: false, status: 400, error: 'Valid US phone and customerId required' };
  const cleanAction = action === 'confirm' ? 'confirm' : 'link';
  const key = customerPhoneLookupKey(e164);
  const requestedRole = role !== undefined && role !== null && String(role).trim() !== '' ? normalizeNewRole(role) : null;
  return conn.transaction(async (trx) => {
    await lockSmsPhone(trx, e164);
    const cust = await trx('customers').where({ id: customerId }).whereNull('deleted_at').forUpdate().first(hhLink._shared.CUSTOMER_LINK_COLS);
    if (!cust) return { ok: false, status: 404, error: 'Customer not found' };
    const invalid = await validateOperatorLinkEligibility(trx, cust, { action: cleanAction, e164, key, customerId });
    if (invalid) return invalid;
    const isTenant = (await tenantPhoneKeys(customerId, { conn: trx })).has(key);
    const target = resolveTargetSlotAndRole(cust, { action: cleanAction, key, requestedRole, isTenant });
    if (target.error) return target.error;
    const { existingIdx, slotIdx, effectiveRole } = target;
    const patch = buildOperatorLinkPatch(trx, cust, {
      slotIdx, isExisting: existingIdx >= 0, e164, key, contactName, cleanRole: effectiveRole, actorId,
    });
    await trx('customers').where({ id: customerId }).update(patch);
    const isConfirm = cleanAction === 'confirm' || existingIdx >= 0;
    await trx('activity_log').insert({
      customer_id: customerId,
      action: isConfirm ? 'sms_household_confirmed' : 'sms_household_linked',
      description: `${isConfirm ? 'Confirmed' : 'Linked'} household SMS contact ***${key.slice(-4)} (slot ${slotIdx + 1})`,
      metadata: JSON.stringify({ phone_last4: key.slice(-4), slot: slotIdx + 1, role: effectiveRole, by: String(actorId) }),
    });
    return { ok: true, status: 200, slot: slotIdx + 1, role: effectiveRole };
  });
}

function removePhoneFromSlots(cust, matchSet, patch) {
  const remaining = [];
  SERVICE_CONTACT_SLOTS.forEach((s, idx) => {
    const email = String(cust[s.email] || '').trim() || null;
    const phone = matchSet.has(idx) ? null : (cust[s.phone] || null);
    const name = matchSet.has(idx) && !email ? null : (cust[s.name] || null);
    const role = matchSet.has(idx) && !email ? null : (cust[s.roleCol] || null);
    if (name || phone || email) remaining.push({ name, phone, email, role });
  });
  SERVICE_CONTACT_SLOTS.forEach((s, idx) => {
    const entry = remaining[idx] || { name: null, phone: null, email: null, role: null };
    patch[s.name] = entry.name; patch[s.phone] = entry.phone; patch[s.email] = entry.email; patch[s.roleCol] = entry.role;
  });
  return remaining.filter((s) => s.phone || s.email).map((s) => ({ phone: s.phone, email: s.email }));
}

async function operatorUnlinkHouseholdContact(conn, { phone, customerId, actorId = 'admin' }) {
  const key = phoneMatchDigits(phone).length ? phoneIdentityKey(phone) : null;
  if (!key || !customerId) return { ok: false, status: 400, error: 'Valid phone and customerId required' };
  const lockTarget = toE164(phone);
  return conn.transaction(async (trx) => {
    await lockSmsPhone(trx, lockTarget);
    const cust = await trx('customers').where({ id: customerId }).whereNull('deleted_at').forUpdate().first(hhLink._shared.CUSTOMER_LINK_COLS);
    if (!cust) return { ok: false, status: 404, error: 'Customer not found' };
    const matchingIdxs = findSlotIndicesByKey(cust, key);
    const prefs = { ...hhLink._shared.parsePrefs(cust.service_preferences) };
    if (!matchingIdxs.length && !hasAutoLinkedKey(cust, key)) {
      return { ok: false, status: 404, error: 'Contact phone is not linked on this account' };
    }
    const matchSet = new Set(matchingIdxs);
    const keptSlotPhones = SERVICE_CONTACT_SLOTS.filter((_, idx) => !matchSet.has(idx)).map((s) => cust[s.phone]).filter(Boolean);
    const surviving10Keys = new Set(keptSlotPhones.map((p) => phoneKeyOf(p)).filter((k) => k.length >= 10));
    const key10 = phoneKeyOf(lockTarget);
    const collides10 = key10.length >= 10 && surviving10Keys.has(key10);
    if (matchingIdxs.length && collides10) {
      return { ok: false, status: 409, error: 'Another contact slot shares these last 10 digits — edit contacts in Customer 360' };
    }
    const patch = { updated_at: trx.fn.now() };
    const survivingSlots = matchingIdxs.length ? removePhoneFromSlots(cust, matchSet, patch) : null;
    if (key10.length >= 10 && !collides10) {
      for (const k of ['unconsented_slot_phone_keys', 'no_login_slot_phone_keys', 'login_attested_phone_keys']) {
        prunePrefKey(prefs, k, (v) => phoneKeyOf(v) !== key10);
      }
    }
    for (const k of ['auto_linked_sms_slot_phones', 'auto_linked_sms_contacts', 'office_confirmed_slot_phones']) {
      prunePrefKey(prefs, k, (e) => !e || phoneIdentityKey(e.phone_key || e.phone) !== key);
    }
    patch.service_preferences = JSON.stringify(prefs);
    await trx('customers').where({ id: customerId }).update(patch);
    if (survivingSlots) {
      await require('./contact-notification-prefs').pruneContactNotificationPrefs(trx, customerId, survivingSlots);
      await require('../middleware/auth').revokeRemovedContactRefreshSessions(trx, customerId, survivingSlots.map((s) => s.phone).filter(Boolean));
    }
    await trx('activity_log').insert({
      customer_id: customerId, action: 'sms_household_unlinked',
      description: `Removed household contact ***${key.slice(-4)}`,
      metadata: JSON.stringify({ phone_last4: key.slice(-4), slots_removed: matchingIdxs.map((i) => i + 1), by: String(actorId) }),
    });
    return { ok: true, status: 200, removed: true };
  });
}

async function attachThreadHouseholdSuggestion(conn, payload, { req, contactFilter, anchorSid, messages }) {
  if (req?.techRole !== 'admin' || !contactFilter || anchorSid || !Array.isArray(messages) || !messages.length) return payload;
  if (messages.some((m) => m.customerId || m.linkedCustomerId || m.householdContact)) return payload;
  const inboundBodies = messages.filter((m) => m.direction === 'inbound' && !m.spamEnforced && typeof m.body === 'string' && m.body.trim()).map((m) => m.body.trim()).slice(0, 6);
  if (!inboundBodies.length) return payload;
  const match = await hhLink.matchHouseholdAccountFromSmsText(conn, { phone: contactFilter, body: inboundBodies[0], recentBodies: inboundBodies.slice(1) }).catch(() => null);
  if (!match) return payload;
  return {
    ...payload,
    householdSuggestion: {
      customerId: match.customerId, customerName: match.customerName, address: match.address,
      matchBasis: match.matchBasis, strongMatch: match.strongMatch, extractedContactName: match.extractedContactName,
      hasFreeSlot: findFirstEmptySlotIndex(match.customer) >= 0,
    },
  };
}

async function handleHouseholdLinkRoute(conn, req, res) {
  const body = req.body || {};
  const action = String(body.action || '').trim().toLowerCase();
  const customerId = typeof body.customerId === 'string' ? body.customerId.trim() : '';
  if (!HOUSEHOLD_UUID_RE.test(customerId)) return res.status(400).json({ error: 'Valid customerId UUID is required' });
  if (!['link', 'confirm', 'unlink'].includes(action)) return res.status(400).json({ error: 'action must be link, confirm, or unlink' });
  const actorId = req.technicianId || req.user?.id || 'admin';
  // The contact and any card waiting on it change together, under the number's lock the first step takes.
  const result = await conn.transaction(async (trx) => {
    const out = action === 'unlink'
      ? await operatorUnlinkHouseholdContact(trx, { phone: body.phone, customerId, actorId })
      : await operatorLinkHouseholdContact(trx, { action, phone: body.phone, customerId, contactName: body.contactName, role: body.role, actorId });
    if (out.ok && action !== 'link') await require('./call-new-number-booking').settleNewNumberCards(trx, { phone: body.phone, customerId, action, actorId });
    return out;
  });
  return res.status(result.status || 200).json(result);
}

module.exports = {
  ALLOWED_NEW_LINK_ROLES, operatorLinkHouseholdContact, operatorUnlinkHouseholdContact,
  attachThreadHouseholdSuggestion, handleHouseholdLinkRoute,
};
