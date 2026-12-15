'use strict';

// Slot-level restriction carry & revert guards for customer merges
// (unconsented_slot_phone_keys, no_login_slot_phone_keys, auto_linked_sms_slot_phones,
// office_confirmed_slot_phones). Uses canonical phoneIdentityKey so international
// contacts never collide with US 10-digit suffixes across merges or undos.

const { phoneIdentityKey } = require('../utils/phone');

const SLOT_PHONE_COLS = ['service_contact_phone', 'service_contact2_phone', 'service_contact3_phone'];

function parsePrefsSafe(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
}

function restrictionSetsOf(rawPrefs) {
  const prefs = parsePrefsSafe(rawPrefs);
  const toTenSet = (arr) => new Set((Array.isArray(arr) ? arr : []).map((k) => String(k || '').replace(/\D/g, '').slice(-10)).filter((k) => k.length === 10));
  const confirmed = new Set(
    (Array.isArray(prefs.office_confirmed_slot_phones) ? prefs.office_confirmed_slot_phones : [])
      .filter((e) => e && e.by && e.at && e.phone_key).map((e) => phoneIdentityKey(String(e.phone_key))).filter(Boolean),
  );
  const unconfirmedAutoLink = new Set();
  for (const e of (Array.isArray(prefs.auto_linked_sms_slot_phones) ? prefs.auto_linked_sms_slot_phones : [])) {
    const k = e && e.phone_key ? phoneIdentityKey(String(e.phone_key)) : null;
    if (k && !confirmed.has(k)) unconfirmedAutoLink.add(k);
  }
  return {
    unconsented: toTenSet(prefs.unconsented_slot_phone_keys),
    noLogin: toTenSet(prefs.no_login_slot_phone_keys),
    unconfirmedAutoLink,
  };
}

function phoneMatchesRestrictionKey(rawPhone, key, mode) {
  if (!rawPhone || !key) return false;
  if (mode === 'ten') return String(rawPhone).replace(/\D/g, '').slice(-10) === key;
  return phoneIdentityKey(String(rawPhone)) === key;
}

function slotRetainsPhoneAfterRevert({ winner, backfills, frozenGroupFields, phoneField, key, mode, mergeWrittenValueUnchanged }) {
  if (!phoneMatchesRestrictionKey(winner[phoneField], key, mode)) return false;
  if (frozenGroupFields.has(phoneField)) return true;
  if (backfills[phoneField] == null) return true;
  return !mergeWrittenValueUnchanged(winner[phoneField], backfills[phoneField]);
}

function mergedRestrictedSlotStillOnWinner({ backfills, priorValues, winner, frozenGroupFields, atomicGroups, mergeWrittenValueUnchanged }) {
  if (!backfills.service_preferences) return false;
  const before = restrictionSetsOf(priorValues.service_preferences);
  const after = restrictionSetsOf(backfills.service_preferences);
  const added = [];
  for (const [kind, mode] of [['unconsented', 'ten'], ['noLogin', 'ten'], ['unconfirmedAutoLink', 'canon']]) {
    for (const key of after[kind]) {
      if (!before[kind].has(key)) added.push({ key, mode });
    }
  }
  if (!added.length) return false;
  const slotPhoneFields = [1, 2, 3].map((n) => atomicGroups[n].fields[1]);
  return added.some(({ key, mode }) => [winner.phone, winner.secondary_phone].some((v) => phoneMatchesRestrictionKey(v, key, mode))
    || slotPhoneFields.some((f) => slotRetainsPhoneAfterRevert({ winner, backfills, frozenGroupFields, phoneField: f, key, mode, mergeWrittenValueUnchanged })));
}

function revertWouldLiftSlotRestrictions({
  phoneCarry, carryActive, carriedSlotFrozen, carriedNumberOnWinner,
  backfills, priorValues, winner, frozenGroupFields, atomicGroups, phone10, mergeWrittenValueUnchanged,
}) {
  if (carryActive) {
    const onOwn = [winner.phone, winner.secondary_phone].some((v) => phone10(v) === phoneCarry.phone_key);
    const movedSlot = [1, 2, 3].some((n) => n !== phoneCarry.slot && carriedNumberOnWinner(n));
    if (onOwn || (carriedSlotFrozen && carriedNumberOnWinner()) || movedSlot) return true;
  }
  return mergedRestrictedSlotStillOnWinner({ backfills, priorValues, winner, frozenGroupFields, atomicGroups, mergeWrittenValueUnchanged });
}

function carryAutoLinkedContacts(loserPrefs, winnerPrefs, winner, backfills) {
  const loserList = Array.isArray(loserPrefs.auto_linked_sms_contacts) ? loserPrefs.auto_linked_sms_contacts : [];
  if (!loserList.length) return null;
  const winnerList = Array.isArray(winnerPrefs.auto_linked_sms_contacts) ? winnerPrefs.auto_linked_sms_contacts : [];
  const held = new Set([
    winner.phone, winner.secondary_phone, ...SLOT_PHONE_COLS.map((c) => backfills[c] || winner[c]),
    ...winnerList.map((e) => e && (e.phone_key || e.phone)),
  ].map((p) => phoneIdentityKey(String(p || ''))).filter(Boolean));
  const moving = loserList.filter((e) => {
    const ck = e ? phoneIdentityKey(String(e.phone_key || e.phone || '')) : null;
    if (!ck || held.has(ck)) return false;
    held.add(ck);
    return true;
  });
  return moving.length ? [...winnerList, ...moving] : null;
}

function carrySlotPreferenceArrays(loserPrefs, winnerPrefs, finalSlotKeys, winner, backfills) {
  const carried = {};
  const finalCanon = new Set(
    SLOT_PHONE_COLS.map((c) => phoneIdentityKey(String(backfills[c] || winner[c] || ''))).filter(Boolean),
  );
  const movedCanon = new Set(
    SLOT_PHONE_COLS.map((c) => phoneIdentityKey(String(backfills[c] || ''))).filter(Boolean),
  );
  const matchesFinal = (k) => finalSlotKeys.has(k) || finalCanon.has(phoneIdentityKey(String(k || '')));
  for (const key of ['unconsented_slot_phone_keys', 'consent_covered_phone_keys', 'no_login_slot_phone_keys']) {
    const moving = (Array.isArray(loserPrefs[key]) ? loserPrefs[key] : []).filter(matchesFinal);
    if (moving.length) carried[key] = [...new Set([...(Array.isArray(winnerPrefs[key]) ? winnerPrefs[key] : []), ...moving])];
  }
  const winnerOwnCanon = new Set(
    SLOT_PHONE_COLS.map((c) => phoneIdentityKey(String(winner[c] || ''))).filter(Boolean),
  );
  const winnerUnconfirmedAuto = restrictionSetsOf(winnerPrefs).unconfirmedAutoLink;
  const loserUnconfirmedAuto = restrictionSetsOf(loserPrefs).unconfirmedAutoLink;
  const importedUnconfirmed = new Set([...loserUnconfirmedAuto].filter((ck) => movedCanon.has(ck) && !winnerOwnCanon.has(ck)));
  for (const key of ['auto_linked_sms_slot_phones', 'office_confirmed_slot_phones']) {
    const moving = (Array.isArray(loserPrefs[key]) ? loserPrefs[key] : []).filter((e) => {
      const ck = e && e.phone_key ? phoneIdentityKey(String(e.phone_key)) : null;
      if (!ck || !finalCanon.has(ck)) return false;
      if (key === 'office_confirmed_slot_phones') return movedCanon.has(ck) && !winnerUnconfirmedAuto.has(ck) && !importedUnconfirmed.has(ck);
      return movedCanon.has(ck) || loserUnconfirmedAuto.has(ck);
    });
    const rawExisting = Array.isArray(winnerPrefs[key]) ? winnerPrefs[key] : [];
    const existing = key === 'office_confirmed_slot_phones' && importedUnconfirmed.size
      ? rawExisting.filter((e) => !importedUnconfirmed.has(e && e.phone_key ? phoneIdentityKey(String(e.phone_key)) : null))
      : rawExisting;
    const staleStripped = existing.length !== rawExisting.length;
    if (!moving.length && !staleStripped) continue;
    const seen = new Set(existing.map((e) => (e && e.phone_key ? phoneIdentityKey(String(e.phone_key)) : null)).filter(Boolean));
    carried[key] = [...existing, ...moving.filter((e) => !seen.has(phoneIdentityKey(String(e.phone_key))))];
  }
  const mergedAutoContacts = carryAutoLinkedContacts(loserPrefs, winnerPrefs, winner, backfills);
  if (mergedAutoContacts) carried.auto_linked_sms_contacts = mergedAutoContacts;
  return carried;
}

module.exports = {
  restrictionSetsOf,
  mergedRestrictedSlotStillOnWinner,
  revertWouldLiftSlotRestrictions,
  carrySlotPreferenceArrays,
};
