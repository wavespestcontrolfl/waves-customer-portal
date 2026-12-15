'use strict';

const {
  resolveSavedHouseholdSmsContact,
  listUniqueHouseholdPhonesForCustomer,
  _private,
} = require('../services/sms-household-link');

const CUST_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUST_ID = '22222222-2222-4222-8222-222222222222';
const HOLDER_PHONE = '+19415550101';
const HOUSEHOLD_PHONE = '+19415550142';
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

function makeFakeDb({ customers = [] } = {}) {
  const state = { customers: customers.map((c) => ({ ...c })) };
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
        const wanted = new Set(bindings.map((b) => String(b)));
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
  return (table) => buildQuery(table);
}

describe('sms-household-link Part 1: saved household attribution (display-only)', () => {
  test('resolves single-owner service_contact spouse/partner and secondary_phone', async () => {
    const db = makeFakeDb({
      customers: [makeCustomer({
        service_contact_name: 'Jordan Rivera',
        service_contact_phone: HOUSEHOLD_PHONE,
        service_contact_role: 'spouse_partner',
      })],
    });
    expect(await resolveSavedHouseholdSmsContact(db, HOUSEHOLD_PHONE)).toMatchObject({
      customerId: CUST_ID,
      customerName: 'Alex Rivera',
      contactName: 'Jordan Rivera',
      slotKind: 'service_contact',
      slotRole: 'spouse_partner',
      autoLinked: false,
      visitTextsEnabled: false,
      displayLabel: 'Jordan Rivera (Alex Rivera)',
    });

    const dbSec = makeFakeDb({
      customers: [makeCustomer({ secondary_phone: HOUSEHOLD_PHONE, secondary_contact_name: 'Sam Rivera' })],
    });
    expect(await resolveSavedHouseholdSmsContact(dbSec, HOUSEHOLD_PHONE)).toMatchObject({
      customerId: CUST_ID,
      slotKind: 'secondary_phone',
      displayLabel: 'Sam Rivera (Alex Rivera)',
    });
  });

  test('skips agent roles (realtor / property_manager), primary phone owners, and shared multi-customer phones', async () => {
    const dbAgent = makeFakeDb({
      customers: [makeCustomer({
        service_contact_name: 'Morgan Lee',
        service_contact_phone: HOUSEHOLD_PHONE,
        service_contact_role: 'real_estate_agent',
      })],
    });
    expect(await resolveSavedHouseholdSmsContact(dbAgent, HOUSEHOLD_PHONE)).toBeNull();

    const dbPrimary = makeFakeDb({ customers: [makeCustomer({ phone: HOUSEHOLD_PHONE })] });
    expect(await resolveSavedHouseholdSmsContact(dbPrimary, HOUSEHOLD_PHONE)).toBeNull();

    const dbShared = makeFakeDb({
      customers: [
        makeCustomer({ id: CUST_ID, service_contact_phone: HOUSEHOLD_PHONE, service_contact_role: 'spouse_partner' }),
        makeCustomer({ id: OTHER_CUST_ID, phone: ALT_PHONE, service_contact_phone: HOUSEHOLD_PHONE, service_contact_role: 'family_member' }),
      ],
    });
    expect(await resolveSavedHouseholdSmsContact(dbShared, HOUSEHOLD_PHONE)).toBeNull();
  });

  test('listUniqueHouseholdPhonesForCustomer returns only non-agent phones unique to that customer', async () => {
    const db = makeFakeDb({
      customers: [
        makeCustomer({
          id: CUST_ID,
          service_contact_phone: HOUSEHOLD_PHONE,
          service_contact_role: 'spouse_partner',
          service_contact2_phone: '+19415550111',
          service_contact2_role: 'property_manager',
          service_contact3_phone: '+19415550122',
          service_contact3_role: 'family_member',
        }),
        makeCustomer({ id: OTHER_CUST_ID, phone: ALT_PHONE, service_contact_phone: '+19415550122' }),
      ],
    });
    expect(await listUniqueHouseholdPhonesForCustomer(db, CUST_ID)).toEqual([HOUSEHOLD_PHONE]);
  });

  test('formatHouseholdDisplayLabel handles missing and matching names', () => {
    expect(_private.formatHouseholdDisplayLabel('Jordan Rivera', 'Alex Rivera')).toBe('Jordan Rivera (Alex Rivera)');
    expect(_private.formatHouseholdDisplayLabel('Alex Rivera', 'Alex Rivera')).toBe('Alex Rivera (Household)');
    expect(_private.formatHouseholdDisplayLabel('', 'Alex Rivera')).toBe('Alex Rivera (Household)');
  });
});
