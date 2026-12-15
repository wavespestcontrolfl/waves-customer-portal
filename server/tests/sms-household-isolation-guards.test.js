'use strict';

const {
  findKnownCallerCustomer,
  findVoiceKnownCallerCustomer,
  knownCallerPhoneExists,
  voiceKnownCallerPhoneExists,
  voiceKnownCallerPhoneClause,
} = require('../utils/known-caller-phone');
const { withServerOwnedPrefs, SERVER_OWNED_PREF_KEYS } = require('../utils/service-preferences-server-keys');
const { contactSlotMayLogIn, publicServiceContactNamesOf } = require('../services/customer-contact');
const { phoneIdentityKey } = require('../utils/phone');
const { _test: dedupeTest } = require('../services/customer-dedupe');

const CUST_ID = '11111111-1111-4111-8111-111111111111';
const HOLDER_PHONE = '+19415550101';
const HOUSEHOLD_PHONE = '+19415550142';
const UK_SAME_SUFFIX = '+449415550142';

function makeCustomer(overrides = {}) {
  return {
    id: CUST_ID,
    first_name: 'Alex',
    last_name: 'Rivera',
    phone: HOLDER_PHONE,
    secondary_phone: null,
    service_contact_name: null,
    service_contact_phone: null,
    service_contact_email: null,
    service_contact_role: null,
    service_contact2_name: null,
    service_contact2_phone: null,
    service_contact2_email: null,
    service_contact2_role: null,
    service_contact3_name: null,
    service_contact3_phone: null,
    service_contact3_email: null,
    service_contact3_role: null,
    service_contacts_consent_at: null,
    service_preferences: {},
    deleted_at: null,
    ...overrides,
  };
}

function makeFakeDb(customers) {
  const state = { customers: customers.map((c) => ({ ...c })) };
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const fn = () => {
    let rows = [...state.customers];
    const q = {
      select() { return q; },
      whereNull(col) { rows = rows.filter((r) => r[col] == null); return q; },
      whereRaw(sql, bindings = []) {
        const wanted = new Set(bindings.flat().map((b) => String(b)));
        if (/auto_linked_sms_slot_phones/i.test(sql)) {
          const canonKey = String(bindings[bindings.length - 1] || '');
          rows = rows.filter((r) => {
            if ([r.phone, r.secondary_phone].some((p) => phoneIdentityKey(String(p || '')) === canonKey)) return true;
            const slotHit = [r.service_contact_phone, r.service_contact2_phone, r.service_contact3_phone]
              .some((p) => phoneIdentityKey(String(p || '')) === canonKey);
            if (!slotHit) return false;
            const prefs = typeof r.service_preferences === 'string'
              ? JSON.parse(r.service_preferences || '{}') : (r.service_preferences || {});
            const auto = Array.isArray(prefs.auto_linked_sms_slot_phones)
              && prefs.auto_linked_sms_slot_phones.some((e) => e && phoneIdentityKey(String(e.phone_key || '')) === canonKey);
            const conf = Array.isArray(prefs.office_confirmed_slot_phones)
              && prefs.office_confirmed_slot_phones.some((e) => e && phoneIdentityKey(String(e.phone_key || '')) === canonKey && e.by && e.at);
            return !(auto && !conf);
          });
          return q;
        }
        rows = rows.filter((r) => [
          r.phone, r.secondary_phone, r.service_contact_phone, r.service_contact2_phone, r.service_contact3_phone,
        ].some((p) => wanted.has(digits(p))));
        return q;
      },
      limit(n) { rows = rows.slice(0, n); return q; },
      then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
    };
    return q;
  };
  fn._state = state;
  return fn;
}

describe('SMS auto-linked household contact isolation guards (PR 2A)', () => {
  test('GUARD: voice lookup excludes unconfirmed SMS auto-linked slots while stored-number messaging safeguards keep seeing them', async () => {
    const db = makeFakeDb([makeCustomer({
      service_contact_phone: HOUSEHOLD_PHONE,
      service_contact_role: 'family_member',
      service_preferences: {
        auto_linked_sms_slot_phones: [{ phone_key: '9415550142', at: '2026-12-14T20:00:00Z', source: 'sms_auto_link' }],
        unconsented_slot_phone_keys: ['9415550142'],
        no_login_slot_phone_keys: ['9415550142'],
      },
    })]);
    // Voice screening excludes unconfirmed slot:
    expect(await findVoiceKnownCallerCustomer(db, HOUSEHOLD_PHONE)).toBeNull();
    expect(await voiceKnownCallerPhoneExists(db, HOUSEHOLD_PHONE)).toBe(false);
    expect(voiceKnownCallerPhoneClause(HOUSEHOLD_PHONE, ['phone']).sql).toContain('auto_linked_sms_slot_phones');

    // Stored-number lookup (missed-call-text-back / cold-text / spam-tag) STILL recognizes the saved customer phone:
    expect(await knownCallerPhoneExists(db, HOUSEHOLD_PHONE)).toBe(true);
    expect((await findKnownCallerCustomer(db, HOUSEHOLD_PHONE))?.id).toBe(CUST_ID);

    // Once office-confirmed, voice screening recognizes the contact again:
    db._state.customers[0].service_preferences.office_confirmed_slot_phones = [
      { phone_key: '9415550142', by: 'admin-1', at: '2026-12-14T21:00:00Z', source: 'sms_household_confirm' },
    ];
    expect((await findVoiceKnownCallerCustomer(db, HOUSEHOLD_PHONE))?.id).toBe(CUST_ID);
  });

  test('GUARD: SERVER_OWNED_PREF_KEYS preserves auto_linked_sms_contacts and contactSlotMayLogIn blocks unconfirmed SMS slots even with consent and attestation', () => {
    expect(SERVER_OWNED_PREF_KEYS).toContain('auto_linked_sms_slot_phones');
    expect(SERVER_OWNED_PREF_KEYS).toContain('auto_linked_sms_contacts');
    const saved = withServerOwnedPrefs(
      {
        auto_linked_sms_slot_phones: [{ phone_key: '9415550142' }],
        auto_linked_sms_contacts: [{ phone: HOUSEHOLD_PHONE, phone_key: '9415550142', name: 'Jordan Rivera' }],
        no_login_slot_phone_keys: ['9415550142'],
      },
      { gate_code: '1234' },
    );
    expect(saved.auto_linked_sms_slot_phones).toEqual([{ phone_key: '9415550142' }]);
    expect(saved.auto_linked_sms_contacts).toEqual([{ phone: HOUSEHOLD_PHONE, phone_key: '9415550142', name: 'Jordan Rivera' }]);
    expect(saved.no_login_slot_phone_keys).toEqual(['9415550142']);

    const prevLogin = process.env.GATE_CONTACT_LOGIN;
    const prevHolderOnly = process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY;
    try {
      process.env.GATE_CONTACT_LOGIN = 'true';
      delete process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY;
      const stampedCust = makeCustomer({
        service_contact_phone: HOUSEHOLD_PHONE,
        service_contacts_consent_at: '2026-12-14T00:00:00Z',
        service_preferences: {
          auto_linked_sms_slot_phones: [{ phone_key: '9415550142', at: '2026-12-14T20:00:00Z' }],
          login_attested_phone_keys: ['9415550142'],
        },
      });
      expect(contactSlotMayLogIn(stampedCust, HOUSEHOLD_PHONE)).toBe(false);
    } finally {
      if (prevLogin === undefined) delete process.env.GATE_CONTACT_LOGIN;
      else process.env.GATE_CONTACT_LOGIN = prevLogin;
      if (prevHolderOnly === undefined) delete process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY;
      else process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY = prevHolderOnly;
    }
  });

  test('GUARD: publicServiceContactNamesOf uses canonical phoneIdentityKey so confirming US number never exposes international same-suffix slot', () => {
    const cust = makeCustomer({
      service_contact_name: 'Jordan UK Unconfirmed',
      service_contact_phone: UK_SAME_SUFFIX,
      service_contact2_name: 'Pat US Confirmed',
      service_contact2_phone: HOUSEHOLD_PHONE,
      service_preferences: {
        auto_linked_sms_slot_phones: [
          { phone_key: UK_SAME_SUFFIX, at: '2026-12-14T20:00:00Z', source: 'sms_auto_link' },
          { phone_key: '9415550142', at: '2026-12-14T20:00:00Z', source: 'sms_auto_link' },
        ],
        office_confirmed_slot_phones: [
          { phone_key: '9415550142', by: 'admin-1', at: '2026-12-14T21:00:00Z' },
        ],
      },
    });
    expect(publicServiceContactNamesOf(cust)).toEqual(['Pat US Confirmed']);
    expect(voiceKnownCallerPhoneClause(UK_SAME_SUFFIX).bindings.at(-1)).toBe('+449415550142');
    expect(voiceKnownCallerPhoneClause(HOUSEHOLD_PHONE).bindings.at(-1)).toBe('9415550142');
    expect(voiceKnownCallerPhoneClause('+4412345678').bindings).toEqual(Array(7).fill('+4412345678'));
    expect(voiceKnownCallerPhoneClause('4412345678').bindings).toEqual(Array(7).fill('4412345678'));
  });

  test('GUARD: customer-dedupe carrySlotPreferenceArrays preserves international SMS isolation and never lets loser confirm an unverified winner slot', () => {
    const intlCarried = dedupeTest.carrySlotPreferenceArrays(
      { auto_linked_sms_slot_phones: [{ phone_key: UK_SAME_SUFFIX, source: 'sms_auto_link' }] },
      {},
      new Set(['9415550142']),
      makeCustomer(),
      { service_contact_phone: UK_SAME_SUFFIX },
    );
    expect(intlCarried.auto_linked_sms_slot_phones).toEqual([{ phone_key: UK_SAME_SUFFIX, source: 'sms_auto_link' }]);

    // carrySlotPreferenceArrays also preserves auto_linked_sms_contacts from loser onto winner while deduplicating held phones:
    const carriedContacts = dedupeTest.carrySlotPreferenceArrays(
      {
        auto_linked_sms_contacts: [
          { phone: HOUSEHOLD_PHONE, phone_key: '9415550142', name: 'Jordan Rivera', source: 'sms_auto_link' },
          { phone: HOLDER_PHONE, phone_key: '9415550101', name: 'Duplicate Primary', source: 'sms_auto_link' },
        ],
      },
      {},
      new Set(),
      makeCustomer(),
      {},
    );
    expect(carriedContacts.auto_linked_sms_contacts).toEqual([
      { phone: HOUSEHOLD_PHONE, phone_key: '9415550142', name: 'Jordan Rivera', source: 'sms_auto_link' },
    ]);

    const staleConfirm = dedupeTest.carrySlotPreferenceArrays(
      { office_confirmed_slot_phones: [{ phone_key: '9415550142', by: 'old-admin', at: '2026-01-01T00:00:00Z' }] },
      { auto_linked_sms_slot_phones: [{ phone_key: '9415550142', source: 'sms_auto_link' }] },
      new Set(['9415550142']),
      makeCustomer({ service_contact_phone: HOUSEHOLD_PHONE }),
      {},
    );
    expect(staleConfirm.office_confirmed_slot_phones).toBeUndefined();

    // Stale confirmation already sitting on winner must be stripped when importing an unconfirmed loser slot:
    const strippedWinnerStale = dedupeTest.carrySlotPreferenceArrays(
      { auto_linked_sms_slot_phones: [{ phone_key: '9415550142', source: 'sms_auto_link' }] },
      { office_confirmed_slot_phones: [{ phone_key: '9415550142', by: 'stale-admin', at: '2025-01-01T00:00:00Z' }] },
      new Set(['9415550142']),
      makeCustomer(),
      { service_contact_phone: HOUSEHOLD_PHONE },
    );
    expect(strippedWinnerStale.office_confirmed_slot_phones).toEqual([]);

    // Confirmed loser auto-link for a number winner ALREADY owns normally must NOT hide winner's contact:
    const sharedConfirmed = dedupeTest.carrySlotPreferenceArrays(
      {
        auto_linked_sms_slot_phones: [{ phone_key: '9415550142', source: 'sms_auto_link' }],
        office_confirmed_slot_phones: [{ phone_key: '9415550142', by: 'admin-1', at: '2026-12-14T21:00:00Z' }],
      },
      {},
      new Set(['9415550142']),
      makeCustomer({ service_contact_phone: HOUSEHOLD_PHONE }),
      {},
    );
    expect(sharedConfirmed.auto_linked_sms_slot_phones).toBeUndefined();

    // Legitimate confirmation for a number ALREADY in winner's slots must be preserved even if loser copies same number unconfirmed:
    const preservedWinnerConfirm = dedupeTest.carrySlotPreferenceArrays(
      { auto_linked_sms_slot_phones: [{ phone_key: '9415550142', source: 'sms_auto_link' }] },
      { office_confirmed_slot_phones: [{ phone_key: '9415550142', by: 'admin-1', at: '2026-12-14T21:00:00Z' }] },
      new Set(['9415550142']),
      makeCustomer({ service_contact_phone: HOUSEHOLD_PHONE }),
      { service_contact2_phone: HOUSEHOLD_PHONE },
    );
    expect(preservedWinnerConfirm.office_confirmed_slot_phones).toBeUndefined();
  });

  test('GUARD: merge undo blocks lifting 10-digit login/consent restrictions on a frozen international slot', () => {
    const atomicGroups = [
      { fields: ['secondary_contact_name', 'secondary_phone'] },
      { fields: ['service_contact_name', 'service_contact_phone', 'service_contact_email', 'service_contact_role'] },
      { fields: ['service_contact2_name', 'service_contact2_phone', 'service_contact2_email', 'service_contact2_role'] },
      { fields: ['service_contact3_name', 'service_contact3_phone', 'service_contact3_email', 'service_contact3_role'] },
    ];
    expect(dedupeTest.revertWouldLiftSlotRestrictions({
      phoneCarry: null, carryActive: false, carriedSlotFrozen: false, carriedNumberOnWinner: () => false,
      backfills: {
        service_contact2_phone: UK_SAME_SUFFIX,
        service_preferences: { no_login_slot_phone_keys: ['9415550142'], unconsented_slot_phone_keys: ['9415550142'] },
      },
      priorValues: { service_preferences: {} },
      winner: makeCustomer({ service_contact2_phone: UK_SAME_SUFFIX }),
      frozenGroupFields: new Set(['service_contact2_phone']),
      atomicGroups,
    })).toBe(true);
  });

  test('GUARD: customer-dedupe revertWouldLiftSlotRestrictions tracks SMS, login, and voice restrictions independently', () => {
    const atomicGroups = [
      { fields: ['secondary_contact_name', 'secondary_phone'] },
      { fields: ['service_contact_name', 'service_contact_phone', 'service_contact_email', 'service_contact_role'] },
      { fields: ['service_contact2_name', 'service_contact2_phone', 'service_contact2_email', 'service_contact2_role'] },
      { fields: ['service_contact3_name', 'service_contact3_phone', 'service_contact3_email', 'service_contact3_role'] },
    ];
    // Winner already had no_login on HOUSEHOLD_PHONE, merge added unconsented + auto_linked_sms_slot_phones:
    // pre-existing login restriction must NOT mask the newly added SMS/voice restrictions on undo!
    const backfills = {
      service_contact2_phone: HOUSEHOLD_PHONE,
      service_preferences: {
        no_login_slot_phone_keys: ['9415550142'],
        unconsented_slot_phone_keys: ['9415550142'],
        auto_linked_sms_slot_phones: [{ phone_key: '9415550142', source: 'sms_auto_link' }],
      },
    };
    const priorValues = {
      service_preferences: {
        no_login_slot_phone_keys: ['9415550142'],
      },
    };
    const winner = makeCustomer({ service_contact2_phone: HOUSEHOLD_PHONE });
    expect(dedupeTest.revertWouldLiftSlotRestrictions({
      phoneCarry: null, carryActive: false, carriedSlotFrozen: false, carriedNumberOnWinner: () => false,
      backfills, priorValues, winner,
      frozenGroupFields: new Set(['service_contact2_phone']), atomicGroups,
    })).toBe(true);
    // Untouched slot that revert will cleanly clear -> allowed.
    expect(dedupeTest.revertWouldLiftSlotRestrictions({
      phoneCarry: null, carryActive: false, carriedSlotFrozen: false, carriedNumberOnWinner: () => false,
      backfills, priorValues, winner,
      frozenGroupFields: new Set(), atomicGroups,
    })).toBe(false);
  });
});
