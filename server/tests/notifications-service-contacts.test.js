jest.mock('../middleware/auth', () => ({ authenticate: (req, res, next) => next() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/account-membership-email', () => ({ sendAccountUpdated: jest.fn(() => Promise.resolve()) }));

const router = require('../routes/notifications');

const {
  serviceContactPayload,
  serviceContactsPayload,
  serviceContactSlotUpdates,
  serviceContactConsentUpdates,
  serviceContactsRequireConsent,
  normalizeContactInput,
  preferenceChangeItems,
  SERVICE_CONTACT_CONSENT_VERSION,
} = router._private;

describe('on-location contact slot helpers', () => {
  test('serviceContactsPayload returns only filled slots in order', () => {
    const row = {
      service_contact_name: 'Terry Tenant',
      service_contact_phone: '+15552220000',
      service_contact_email: 'terry@example.com',
      service_contact2_name: '',
      service_contact2_phone: null,
      service_contact2_email: null,
      service_contact3_name: 'Pat Manager',
      service_contact3_phone: '+15554440000',
      service_contact3_email: '',
    };
    expect(serviceContactsPayload(row)).toEqual([
      expect.objectContaining({ firstName: 'Terry', lastName: 'Tenant', phone: '+15552220000', email: 'terry@example.com' }),
      expect.objectContaining({ firstName: 'Pat', lastName: 'Manager', phone: '+15554440000', email: '' }),
    ]);
  });

  test('serviceContactSlotUpdates compacts the list and nulls trailing slots', () => {
    const updates = serviceContactSlotUpdates([
      { name: 'Sam Spouse', phone: '+15553330000', email: 'sam@example.com' },
    ]);
    expect(updates).toEqual({
      service_contact_name: 'Sam Spouse',
      service_contact_phone: '+15553330000',
      service_contact_email: 'sam@example.com',
      // New person, no previous slot to inherit from — no role.
      service_contact_role: null,
      service_contact2_name: null,
      service_contact2_phone: null,
      service_contact2_email: null,
      service_contact2_role: null,
      service_contact3_name: null,
      service_contact3_phone: null,
      service_contact3_email: null,
      service_contact3_role: null,
    });
  });

  test('serviceContactSlotUpdates clears every slot (and role) for an empty list', () => {
    const before = {
      service_contact_name: 'Terry Tenant', service_contact_phone: '+15552220000',
      service_contact_email: null, service_contact_role: 'tenant',
    };
    const updates = serviceContactSlotUpdates([], before);
    expect(Object.values(updates).every((v) => v === null)).toBe(true);
    expect(Object.keys(updates)).toHaveLength(12);
  });

  test('serviceContactSlotUpdates keeps the role for the same person and clears it for a new one', () => {
    const before = {
      service_contact_name: 'Terry Tenant', service_contact_phone: '+15552220000',
      service_contact_email: 'terry@example.com', service_contact_role: 'tenant',
      service_contact2_name: 'Rhonda Realtor', service_contact2_phone: '+15556660000',
      service_contact2_email: '', service_contact2_role: 'real_estate_agent',
    };
    // Slot 1 re-submitted unchanged, slot 2 replaced by a new person.
    const updates = serviceContactSlotUpdates([
      { name: 'Terry Tenant', phone: '+15552220000', email: 'terry@example.com' },
      { name: 'New Manager', phone: '+15557770000', email: '' },
    ], before);
    // Same person keeps their pipeline-recorded role:
    expect(updates.service_contact_role).toBe('tenant');
    // Replaced identity must not inherit the realtor role:
    expect(updates.service_contact2_role).toBeNull();
  });

  test('serviceContactSlotUpdates carries roles across slot shifts (delete-first compaction)', () => {
    const before = {
      service_contact_name: 'Terry Tenant', service_contact_phone: '+15552220000',
      service_contact_email: '', service_contact_role: 'tenant',
      service_contact2_name: 'Harriet Buyer', service_contact2_phone: '+15558880000',
      service_contact2_email: '', service_contact2_role: 'home_buyer',
    };
    // Contact 1 deleted in the portal — contact 2 shifts into slot 1.
    const updates = serviceContactSlotUpdates([
      { name: 'Harriet Buyer', phone: '+15558880000', email: '' },
    ], before);
    // The shifted person's role travels WITH them into the new slot
    // (codex round-4 P2): per-slot comparison would have dropped it.
    expect(updates.service_contact_role).toBe('home_buyer');
    expect(updates.service_contact2_role).toBeNull();
  });

  test('normalizeContactInput joins and trims the name parts', () => {
    expect(normalizeContactInput({ firstName: '  Sam ', lastName: ' Spouse ', phone: ' +15553330000 ', email: ' sam@example.com ' }))
      .toEqual({ name: 'Sam Spouse', phone: '+15553330000', email: 'sam@example.com' });
    expect(normalizeContactInput({})).toEqual({ name: '', phone: '', email: '' });
  });

  test('serviceContactPayload splits name into first/last', () => {
    expect(serviceContactPayload({ name: 'Pat Van Der Berg', phone: '1', email: 'p@e.com' }))
      .toEqual({ name: 'Pat Van Der Berg', firstName: 'Pat', lastName: 'Van Der Berg', phone: '1', email: 'p@e.com' });
  });

  test('preferenceChangeItems reports a contacts change for serviceContacts saves', () => {
    const items = preferenceChangeItems({ serviceContacts: [{ firstName: 'Sam' }] }, {}, {}, { scope: 'Property' });
    expect(items).toEqual([
      expect.objectContaining({ key: 'serviceContact', label: 'On-location Contacts', scope: 'Property' }),
    ]);
  });
});

describe('service contact consent artifact', () => {
  const contact = { name: 'Sam Spouse', phone: '+15553330000', email: '' };

  test('stamps timestamp, source, and disclosure version on an attested save', () => {
    const updates = serviceContactConsentUpdates([contact], true);
    expect(updates.service_contacts_consent_at).toBeInstanceOf(Date);
    expect(updates.service_contacts_consent_source).toBe('portal_account_holder');
    expect(updates.service_contacts_consent_text_version).toBe(SERVICE_CONTACT_CONSENT_VERSION);
  });

  test('clears the artifact when the save is not attested', () => {
    expect(serviceContactConsentUpdates([contact], false)).toEqual({
      service_contacts_consent_at: null,
      service_contacts_consent_source: null,
      service_contacts_consent_text_version: null,
    });
    // Missing flag (legacy caller) behaves like not attested.
    expect(serviceContactConsentUpdates([contact], undefined).service_contacts_consent_at).toBeNull();
  });

  test('clears the artifact when the recipient list is emptied, even if attested', () => {
    expect(serviceContactConsentUpdates([], true).service_contacts_consent_at).toBeNull();
  });

  test('phone-bearing saves REQUIRE the attestation — fail closed for legacy/direct callers', () => {
    // Phone present, flag missing / false / truthy-but-not-true → rejected.
    expect(serviceContactsRequireConsent([contact], undefined)).toBe(true);
    expect(serviceContactsRequireConsent([contact], false)).toBe(true);
    expect(serviceContactsRequireConsent([contact], 'yes')).toBe(true);
    // Phone present + explicit attestation → allowed.
    expect(serviceContactsRequireConsent([contact], true)).toBe(false);
    // Email-only or empty list -> no attestation needed.
    expect(serviceContactsRequireConsent([{ name: 'Pat', phone: '', email: 'p@e.com' }], undefined)).toBe(false);
    expect(serviceContactsRequireConsent([], undefined)).toBe(false);
  });
});

describe('applyTenantRoles', () => {
  const { applyTenantRoles } = require('../routes/notifications')._private;

  test('skips tenant lookup when no phone slots are present (clear-all)', async () => {
    const fakeTrx = { raw: jest.fn() };
    const updates = {
      service_contact_phone: null, service_contact_role: null,
      service_contact2_phone: null, service_contact2_role: null,
      service_contact3_phone: null, service_contact3_role: null,
    };
    const out = await applyTenantRoles(fakeTrx, 'cust-1', updates);
    expect(out).toBe(updates);
    expect(fakeTrx.raw).not.toHaveBeenCalled();
  });

  test('forces role=tenant for any slot whose phone is in tenantPhoneKeys and keeps other slots untouched', async () => {
    const fakeTrx = {
      raw: jest.fn()
        .mockResolvedValueOnce({ rows: [{ phone_key: '9415550111' }] })
        .mockResolvedValueOnce({ rows: [] }),
    };
    const updates = {
      service_contact_phone: '+19415550111', service_contact_role: null,
      service_contact2_phone: '+19415550222', service_contact2_role: 'home_buyer',
      service_contact3_phone: null, service_contact3_role: null,
    };
    await applyTenantRoles(fakeTrx, 'cust-1', updates);
    expect(updates.service_contact_role).toBe('tenant');
    expect(updates.service_contact2_role).toBe('home_buyer');
  });
});
