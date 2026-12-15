'use strict';

const {
  resolveSavedHouseholdSmsContact,
  resolveSavedHouseholdSmsContactsBatch,
  listUniqueHouseholdPhonesForCustomer,
  _private,
} = require('../services/sms-household-link');

const CUST_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUST_ID = '22222222-2222-4222-8222-222222222222';
const HOLDER_PHONE = '+19415550101';
const HOUSEHOLD_PHONE = '+19415550142';
const SECOND_HH_PHONE = '+19415550163';
const ALT_PHONE = '+19415550188';

function makeCustomer(overrides = {}) {
  return {
    id: CUST_ID,
    first_name: 'Alex',
    last_name: 'Rivera',
    phone: HOLDER_PHONE,
    secondary_phone: null,
    secondary_contact_name: null,
    service_contact_name: null,
    service_contact_phone: null,
    service_contact_role: null,
    service_contact2_name: null,
    service_contact2_phone: null,
    service_contact2_role: null,
    service_contact3_name: null,
    service_contact3_phone: null,
    service_contact3_role: null,
    service_preferences: {},
    deleted_at: null,
    ...overrides,
  };
}

function makeFakeDb({ customers = [] } = {}) {
  const state = { customers: customers.map((c) => ({ ...c })), queryCount: 0 };
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const buildQuery = (table) => {
    let rows = [...(state[table] || [])];
    const q = {
      select() { return q; },
      where(arg1, arg2) {
        if (arg1 && typeof arg1 === 'object') {
          rows = rows.filter((r) => Object.entries(arg1).every(([k, v]) => r[k] === v));
          return q;
        }
        rows = rows.filter((r) => r[arg1] === arg2);
        return q;
      },
      whereNull(col) { rows = rows.filter((r) => r[col] == null); return q; },
      whereRaw(_sql, bindings = []) {
        state.queryCount += 1;
        const wanted = new Set(bindings.flat().map((b) => String(b)));
        rows = rows.filter((r) => [
          r.phone, r.secondary_phone, r.service_contact_phone, r.service_contact2_phone, r.service_contact3_phone,
        ].some((p) => wanted.has(digits(p))));
        return q;
      },
      limit(n) { rows = rows.slice(0, n); return q; },
      first() { return Promise.resolve(rows[0] || undefined); },
      then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
    };
    return q;
  };
  const fn = (table) => buildQuery(table);
  fn._state = state;
  return fn;
}

describe('sms-household-link Part 1: saved household attribution (display-only)', () => {
  test('resolves single-owner service_contact spouse/partner and secondary_phone without inaccurate visitTextsEnabled', async () => {
    const db = makeFakeDb({
      customers: [makeCustomer({
        service_contact_name: 'Jordan Rivera',
        service_contact_phone: HOUSEHOLD_PHONE,
        service_contact_role: 'spouse_partner',
      })],
    });
    const res = await resolveSavedHouseholdSmsContact(db, HOUSEHOLD_PHONE);
    expect(res).toMatchObject({
      customerId: CUST_ID,
      customerName: 'Alex Rivera',
      contactName: 'Jordan Rivera',
      slotKind: 'service_contact',
      slotRole: 'spouse_partner',
      autoLinked: false,
      displayLabel: 'Jordan Rivera (Alex Rivera)',
    });
    expect(res.visitTextsEnabled).toBeUndefined();

    const dbSec = makeFakeDb({
      customers: [makeCustomer({ secondary_phone: HOUSEHOLD_PHONE, secondary_contact_name: 'Sam Rivera' })],
    });
    expect(await resolveSavedHouseholdSmsContact(dbSec, HOUSEHOLD_PHONE)).toMatchObject({
      customerId: CUST_ID,
      slotKind: 'secondary_phone',
      displayLabel: 'Sam Rivera (Alex Rivera)',
    });
  });

  test('GUARD: international senders never collide with US 10-digit household numbers', async () => {
    const db = makeFakeDb({
      customers: [makeCustomer({
        service_contact_name: 'Jordan Rivera',
        service_contact_phone: '+19415550142',
        service_contact_role: 'spouse_partner',
      })],
    });
    // UK number sharing the last 10 digits must NOT attribute to the US household.
    expect(await resolveSavedHouseholdSmsContact(db, '+449415550142')).toBeNull();
  });

  test('GUARD: secondary_phone also listed in an agent-role slot is excluded consistently from attribution AND history', async () => {
    const db = makeFakeDb({
      customers: [makeCustomer({
        secondary_phone: HOUSEHOLD_PHONE,
        secondary_contact_name: 'Morgan Lee',
        service_contact_name: 'Morgan Lee',
        service_contact_phone: HOUSEHOLD_PHONE,
        service_contact_role: 'real_estate_agent',
      })],
    });
    expect(await resolveSavedHouseholdSmsContact(db, HOUSEHOLD_PHONE)).toBeNull();
    expect(await listUniqueHouseholdPhonesForCustomer(db, CUST_ID)).toEqual([]);
  });

  test('skips primary phone owners and shared multi-customer phones, and batches inbox lookups into 1 SQL query', async () => {
    const db = makeFakeDb({
      customers: [
        makeCustomer({
          id: CUST_ID,
          service_contact_name: 'Jordan Rivera',
          service_contact_phone: HOUSEHOLD_PHONE,
          service_contact_role: 'spouse_partner',
          service_contact2_name: 'Casey Rivera',
          service_contact2_phone: SECOND_HH_PHONE,
          service_contact2_role: 'family_member',
          service_contact3_phone: '+19415550122',
          service_contact3_role: 'family_member',
        }),
        makeCustomer({ id: OTHER_CUST_ID, phone: ALT_PHONE, service_contact_phone: '+19415550122' }),
      ],
    });
    const batch = await resolveSavedHouseholdSmsContactsBatch(db, [HOUSEHOLD_PHONE, SECOND_HH_PHONE, '+19415550122', HOLDER_PHONE]);
    expect(db._state.queryCount).toBe(1);
    expect(batch.get('9415550142')?.displayLabel).toBe('Jordan Rivera (Alex Rivera)');
    expect(batch.get('9415550163')?.displayLabel).toBe('Casey Rivera (Alex Rivera)');
    expect(batch.has('9415550122')).toBe(false);
    expect(batch.has('9415550101')).toBe(false);

    // Mixed batch with an invalid/short phone key must skip keys that have no phoneMatchDigits variants.
    const dbMixed = makeFakeDb({
      customers: [
        makeCustomer({ id: CUST_ID, service_contact_phone: HOUSEHOLD_PHONE, service_contact2_phone: '12345' }),
        makeCustomer({ id: OTHER_CUST_ID, phone: ALT_PHONE, service_contact_phone: '12345' }),
      ],
    });
    const mixedBatch = await resolveSavedHouseholdSmsContactsBatch(dbMixed, [HOUSEHOLD_PHONE, '12345']);
    expect(mixedBatch.has('9415550142')).toBe(true);
    expect(mixedBatch.has('12345')).toBe(false);

    expect(await listUniqueHouseholdPhonesForCustomer(db, CUST_ID)).toEqual([HOUSEHOLD_PHONE, SECOND_HH_PHONE]);
  });

  test('formatHouseholdDisplayLabel handles missing and matching names', () => {
    expect(_private.formatHouseholdDisplayLabel('Jordan Rivera', 'Alex Rivera')).toBe('Jordan Rivera (Alex Rivera)');
    expect(_private.formatHouseholdDisplayLabel('Alex Rivera', 'Alex Rivera')).toBe('Alex Rivera (Household)');
    expect(_private.formatHouseholdDisplayLabel('', 'Alex Rivera')).toBe('Alex Rivera (Household)');
  });
});
