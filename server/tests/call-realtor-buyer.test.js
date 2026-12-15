jest.mock('../services/customer-default-rows', () => ({ createDefaultCustomerRows: jest.fn(async () => {}) }));
jest.mock('../services/call-created-customer-line-type', () => ({ flagNonMobileCallCustomer: jest.fn(async () => {}) }));
jest.mock('../services/stripe', () => ({ ensureStripeCustomer: jest.fn(async () => {}) }));
jest.mock('../routes/admin-customers', () => ({
  ensureCustomerAccount: jest.fn(async () => ({ accountId: 'acct-buyer-1', existingCustomer: null, matchType: null, created: true })),
}));

const fs = require('fs');
const {
  BUYER_PROPERTY_CONFLICT_FLAG,
  CALLER_REALTOR_OPTIN_SOURCE,
  callRealtorBuyerBookingActive,
  isRodentInspectionRequest,
  selectSinglePayingBuyerCandidate,
  isAuthorizedRodentInspectionArrangerBooking,
  findConflictingPropertyOwner,
  resolveRealtorBuyerCustomerTarget,
  createOrLinkPromotedBuyerCustomer,
  confirmPromotedCallerServiceContactOptin,
  resolveImpliedSmsRouting,
  rodentArrangerBookingBlocked,
  projectBuyerContact,
  buildSecondarySlotServicePrefsPatch,
  selectSameCallConfirmationExtraContacts,
  shouldSkipCrossCustomerSlotCheck,
  effectiveSecondarySmsConsent,
} = require('../services/call-realtor-buyer');
const { canAutoRoute, deriveCallReviewBridge } = require('../services/call-triage-flags');
const { contactSlotMayLogIn } = require('../services/customer-contact');
const { withServerOwnedPrefs } = require('../utils/service-preferences-server-keys');

const AV_CLEAN = {
  status: 'validated_accept',
  inServiceArea: true,
  county: 'Sarasota County',
  validatedAddress: { streetLine1: '100 Sample Ln', city: 'Sarasota', state: 'FL', zip: '34232' },
};

function makeRodentExtraction(overrides = {}) {
  return {
    meta: { schema_version: '2.0', is_voicemail: false, is_spam: false, call_nature: 'customer_service' },
    caller: {
      first_name: 'Sample',
      last_name: 'Realtor',
      phone_e164: '+15550111111',
      email: 'realtor@example.com',
      relationship_to_property: 'real_estate_agent',
      on_site_authorization: false,
      ...(overrides.caller || {}),
    },
    property: {
      service_address: { street_line_1: '100 Sample Ln', city: 'Sarasota', state: 'FL', postal_code: '34232', county: 'Sarasota' },
      property_type: 'residential',
      ...(overrides.property || {}),
    },
    service_request: {
      service_intent: 'inspection_only',
      specific_service_name: 'Rodent Inspection Service',
      primary_service_category: 'rodents',
      pests_observed: [],
      pests_observed_status: 'not_discussed',
      ...(overrides.service_request || {}),
    },
    scheduling: {
      status: 'confirmed',
      confirmed_start_at: '2026-12-16T15:00:00-05:00',
      ...(overrides.scheduling || {}),
    },
    confidence: { overall: 0.9, service_address: 0.9 },
    consent: {},
    secondary_contacts: overrides.secondary_contacts !== undefined ? overrides.secondary_contacts : [
      {
        first_name: 'Sample',
        last_name: 'Buyer',
        phone_e164: '+15550199999',
        email: 'buyer@example.com',
        role: 'home_buyer',
        is_billing_party: true,
        wants_notifications: true,
      },
      {
        first_name: 'Listing',
        last_name: 'Agent',
        phone_e164: '+15550177777',
        email: 'listing@example.com',
        role: 'real_estate_agent',
        is_billing_party: false,
        wants_notifications: true,
      },
    ],
    triage_flags: overrides.triage_flags !== undefined ? overrides.triage_flags : ['caller_not_authorized'],
  };
}

function makeConflictDb({ buyerRows = [], ownerCandidates = [], propOwnerCandidates = [], linkedCustomer = null, existingVisit = null, triageInserts = [], ownerQueries = [] } = {}) {
  const db = jest.fn((table) => {
    if (table === 'customers') {
      return {
        whereNull: () => ({
          whereRaw: () => ({ select: async () => buyerRows }),
        }),
        where: (w) => {
          if (w === 'active') {
            return {
              whereNull: () => ({
                where: () => ({
                  whereRaw: (sql, bindings) => {
                    ownerQueries.push({ table, sql, bindings });
                    return { limit: () => ({ select: async () => ownerCandidates }) };
                  },
                }),
              }),
            };
          }
          return { first: async () => linkedCustomer };
        },
      };
    }
    if (table === 'customer_properties as cp') {
      return {
        join: () => ({
          where: () => ({
            where: () => ({
              whereNull: () => ({
                where: () => ({
                  whereRaw: () => ({
                    limit: () => ({ select: async () => propOwnerCandidates }),
                  }),
                }),
              }),
            }),
          }),
        }),
      };
    }
    if (table === 'scheduled_services') {
      return { where: () => ({ whereNot: () => ({ first: async () => existingVisit }) }) };
    }
    if (table === 'triage_items') {
      return {
        insert: (row) => {
          triageInserts.push(row);
          return { onConflict: () => ({ ignore: async () => 1 }) };
        },
      };
    }
    throw new Error(`unexpected table ${table}`);
  });
  db.raw = (sql) => sql;
  return { db, triageInserts };
}

describe('GATE_CALL_REALTOR_BUYER_BOOKING gate default & strict activation', () => {
  const savedEnv = process.env.GATE_CALL_REALTOR_BUYER_BOOKING;
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.GATE_CALL_REALTOR_BUYER_BOOKING;
    else process.env.GATE_CALL_REALTOR_BUYER_BOOKING = savedEnv;
  });

  test('stays dark by default and flips on only when explicitly true', async () => {
    delete process.env.GATE_CALL_REALTOR_BUYER_BOOKING;
    expect(callRealtorBuyerBookingActive()).toBe(false);
    const { db } = makeConflictDb();
    expect(await resolveRealtorBuyerCustomerTarget({
      db, v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111', extracted: { address_line1: '100 Sample Ln' },
    })).toEqual({ promoted: false, conflict: false });

    process.env.GATE_CALL_REALTOR_BUYER_BOOKING = 'false';
    expect(callRealtorBuyerBookingActive()).toBe(false);
    process.env.GATE_CALL_REALTOR_BUYER_BOOKING = 'true';
    expect(callRealtorBuyerBookingActive()).toBe(true);
  });
});

describe('selectSinglePayingBuyerCandidate', () => {
  test('selects ONE unambiguous paying home_buyer on realtor/lender calls', () => {
    const ext = makeRodentExtraction();
    const res = selectSinglePayingBuyerCandidate({ extraction: ext, callerPhone: '+15550111111' });
    expect(res).toMatchObject({
      firstName: 'Sample', lastName: 'Buyer', phoneE164: '+15550199999', phoneKey: '5550199999', email: 'buyer@example.com',
    });

    const lender = selectSinglePayingBuyerCandidate({
      extraction: makeRodentExtraction({ caller: { relationship_to_property: 'lender' } }),
      callerPhone: '+15550111111',
    });
    expect(lender?.phoneKey).toBe('5550199999');
  });

  test('fails closed on non-realtor callers, 0 or 2 billing parties, wrong role, missing/invalid fields, or caller collisions', () => {
    expect(selectSinglePayingBuyerCandidate({
      extraction: makeRodentExtraction({ caller: { relationship_to_property: 'homeowner' } }), callerPhone: '+15550111111',
    })).toBeNull();
    expect(selectSinglePayingBuyerCandidate({
      extraction: makeRodentExtraction({ secondary_contacts: [] }), callerPhone: '+15550111111',
    })).toBeNull();
    expect(selectSinglePayingBuyerCandidate({
      extraction: makeRodentExtraction({
        secondary_contacts: [
          { first_name: 'Buyer', last_name: 'One', phone_e164: '+15550199999', email: 'one@example.com', role: 'home_buyer', is_billing_party: true },
          { first_name: 'Buyer', last_name: 'Two', phone_e164: '+15550188888', email: 'two@example.com', role: 'home_buyer', is_billing_party: true },
        ],
      }),
      callerPhone: '+15550111111',
    })).toBeNull();

    const invalidCases = [
      { role: 'spouse_partner' },
      { last_name: '' },
      { email: 'not-an-email' },
      { phone_e164: '+11205550199' },
      { phone_e164: '+442079460958' },
      { phone_e164: '+15550111111' },
      { email: 'realtor@example.com' },
      { first_name: 'Sample', last_name: 'Realtor' },
    ];
    for (const patch of invalidCases) {
      const ext = makeRodentExtraction({
        secondary_contacts: [{
          first_name: 'Sample', last_name: 'Buyer', phone_e164: '+15550199999',
          email: 'buyer@example.com', role: 'home_buyer', is_billing_party: true, ...patch,
        }],
      });
      expect(selectSinglePayingBuyerCandidate({ extraction: ext, callerPhone: '+15550111111' })).toBeNull();
    }

    // Conflicting buyer contact copies sharing a phone or email MUST fail closed (never merge or transfer billing flag).
    expect(selectSinglePayingBuyerCandidate({
      extraction: makeRodentExtraction(),
      secondaryContacts: [
        { first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer-a@example.com', role: 'home_buyer', is_billing_party: true },
        { first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer-b@example.com', role: 'home_buyer', is_billing_party: false },
      ],
      callerPhone: '+15550111111',
    })).toBeNull();

    expect(selectSinglePayingBuyerCandidate({
      extraction: makeRodentExtraction(),
      secondaryContacts: [
        { first_name: 'Alice', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com', role: 'home_buyer', is_billing_party: true },
        { first_name: 'Bob', last_name: 'Other', phone: '+15550199999', email: 'buyer@example.com', role: 'home_buyer', is_billing_party: true },
      ],
      callerPhone: '+15550111111',
    })).toBeNull();

    // When resolveCallSecondaryContacts already rejected a V2 contact (secondaryContacts: []), do NOT resurrect it from extraction.
    expect(selectSinglePayingBuyerCandidate({
      extraction: makeRodentExtraction(),
      secondaryContacts: [],
      callerPhone: '+15550111111',
    })).toBeNull();

    // Actual external telecom call leg is excluded from buyer candidates even when contactPhone is a different callback number.
    expect(selectSinglePayingBuyerCandidate({
      extraction: makeRodentExtraction(),
      call: { direction: 'inbound', from_phone: '+15550199999' },
      callerPhone: '+15550111111',
    })).toBeNull();
  });
});

describe('Rodent Inspection arranger authorization & routing integration', () => {
  test('strictly allowlists inspection_only rodent inspection names and rejects treatment/exclusion/trapping', () => {
    for (const name of ['Rodent Inspection Service', 'Rodent Inspection', 'Rat Inspection', 'Mouse Inspection Report']) {
      expect(isRodentInspectionRequest({ service_intent: 'inspection_only', specific_service_name: name })).toBe(true);
    }
    for (const sr of [
      { service_intent: 'treatment', specific_service_name: 'Rodent Inspection Service' },
      { service_intent: 'inspection_only', specific_service_name: 'Rodent Exclusion' },
      { service_intent: 'inspection_only', specific_service_name: 'Rodent Trapping' },
      { service_intent: 'inspection_only', specific_service_name: 'Rodent Bait Station' },
      { service_intent: 'inspection_only', specific_service_name: '' },
    ]) {
      expect(isRodentInspectionRequest(sr)).toBe(false);
    }
  });

  test('gate OFF keeps caller_not_authorized blocked; gate ON clears it for buyer or realtor with complete paying buyer, never without buyer', () => {
    const ext = makeRodentExtraction();
    expect(isAuthorizedRodentInspectionArrangerBooking(ext, { realtorBuyerBooking: false, contactPhone: '+15550111111' })).toBe(false);
    expect(canAutoRoute(ext, { addressValidation: AV_CLEAN, contactPhone: '+15550111111', realtorBuyerBooking: false }).allowed).toBe(false);

    expect(isAuthorizedRodentInspectionArrangerBooking(ext, { realtorBuyerBooking: true, contactPhone: '+15550111111' })).toBe(true);
    expect(canAutoRoute(ext, { addressValidation: AV_CLEAN, contactPhone: '+15550111111', realtorBuyerBooking: true }).allowed).toBe(true);
    expect(deriveCallReviewBridge({
      addressValidation: AV_CLEAN, extracted: { address_line1: '100 Sample Ln' }, v2TriageFlags: ['caller_not_authorized'],
      callerRelationship: 'real_estate_agent', v2Extraction: ext, realtorBuyerBooking: true, contactPhone: '+15550111111',
    }).needsConfirmation).not.toContain('caller_not_authorized');

    const noBuyerExt = makeRodentExtraction({ secondary_contacts: [] });
    expect(isAuthorizedRodentInspectionArrangerBooking(noBuyerExt, { realtorBuyerBooking: true, contactPhone: '+15550111111' })).toBe(false);
    expect(canAutoRoute(noBuyerExt, { addressValidation: AV_CLEAN, contactPhone: '+15550111111', realtorBuyerBooking: true }).allowed).toBe(false);

    const selfBuyerExt = makeRodentExtraction({
      caller: { relationship_to_property: 'home_buyer', on_site_authorization: false }, secondary_contacts: [],
    });
    expect(isAuthorizedRodentInspectionArrangerBooking(selfBuyerExt, { realtorBuyerBooking: true, contactPhone: '+15550111111' })).toBe(true);
    expect(canAutoRoute(selfBuyerExt, { addressValidation: AV_CLEAN, contactPhone: '+15550111111', realtorBuyerBooking: true }).allowed).toBe(true);

    const unconfirmedExt = makeRodentExtraction({ scheduling: { status: 'requested', confirmed_start_at: null } });
    expect(isAuthorizedRodentInspectionArrangerBooking(unconfirmedExt, { realtorBuyerBooking: true, contactPhone: '+15550111111' })).toBe(false);
  });
});

describe('Property-owner collision guard, buyer creation/linking, opt-in preservation, and direct SMS routing', () => {
  const savedEnv = process.env.GATE_CALL_REALTOR_BUYER_BOOKING;
  const savedSecEnv = process.env.GATE_CALL_SECONDARY_CONTACT;
  beforeEach(() => {
    process.env.GATE_CALL_REALTOR_BUYER_BOOKING = 'true';
    process.env.GATE_CALL_SECONDARY_CONTACT = 'true';
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.GATE_CALL_REALTOR_BUYER_BOOKING;
    else process.env.GATE_CALL_REALTOR_BUYER_BOOKING = savedEnv;
    if (savedSecEnv === undefined) delete process.env.GATE_CALL_SECONDARY_CONTACT;
    else process.env.GATE_CALL_SECONDARY_CONTACT = savedSecEnv;
  });

  test('blocks promotion and files buyer_property_owner_conflict when an unrelated active owner exists at the property', async () => {
    const { db, triageInserts } = makeConflictDb({
      ownerCandidates: [{ id: 'seller-1', first_name: 'Current', last_name: 'Seller', address_line1: '100 Sample Ln', city: 'Sarasota', zip: '34232' }],
    });
    const res = await resolveRealtorBuyerCustomerTarget({
      db, call: { id: 'call-1' }, v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111',
      extracted: { address_line1: '100 Sample Ln', city: 'Sarasota', zip: '34232' },
    });
    expect(res).toMatchObject({ promoted: false, conflict: true, reason: 'existing_property_owner_conflict', conflictCustomerIds: ['seller-1'] });
    expect(triageInserts[0]).toMatchObject({ call_log_id: 'call-1', reason_code: BUYER_PROPERTY_CONFLICT_FLAG, category: 'customer_field_conflict' });

    const selfCheck = await findConflictingPropertyOwner(db, {
      buyerCustomerId: 'seller-1', address: { address_line1: '100 Sample Ln', city: 'Sarasota', zip: '34232' },
    });
    expect(selfCheck).toEqual({ conflict: false, conflictCustomerIds: [] });

    // Unit-first address ("Apt 4, 100 Sample Ln") extracts street house number 100 (not unit 4) and catches existing owner with Apt 4.
    const unitFirstQueries = [];
    const unitFirstDb = makeConflictDb({
      ownerCandidates: [{ id: 'seller-u4', first_name: 'Current', last_name: 'Seller', address_line1: '100 Sample Ln', address_line2: 'Apt 4', city: 'Sarasota', zip: '34232' }],
      ownerQueries: unitFirstQueries,
    });
    expect(await findConflictingPropertyOwner(unitFirstDb.db, {
      address: { address_line1: 'Apt 4, 100 Sample Ln', city: 'Sarasota', zip: '34232' },
    })).toMatchObject({ conflict: true, conflictCustomerIds: ['seller-u4'] });
    expect(unitFirstQueries[0].bindings).toEqual(['(^|[^0-9])100([^0-9]|$)']);

    // Missing street/house number fails CLOSED so unchecked properties cannot auto-promote.
    expect(await findConflictingPropertyOwner(db, { address: { address_line1: '' } }))
      .toEqual({ conflict: true, conflictCustomerIds: [], reason: 'missing_property_address' });
    expect(await findConflictingPropertyOwner(db, { address: { address_line1: 'Sample Lane' } }))
      .toEqual({ conflict: true, conflictCustomerIds: [], reason: 'missing_property_address' });

    // Secondary property in customer_properties owned by another active customer also blocks promotion.
    const { db: propConflictDb, triageInserts: propCards } = makeConflictDb({
      propOwnerCandidates: [{ id: 'landlord-2', address_line1: '100 Sample Ln', city: 'Sarasota', zip: '34232' }],
    });
    const propRes = await resolveRealtorBuyerCustomerTarget({
      db: propConflictDb, call: { id: 'call-prop-1' }, v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111',
      extracted: { address_line1: '100 Sample Ln', city: 'Sarasota', zip: '34232' },
    });
    expect(propRes).toMatchObject({ promoted: false, conflict: true, reason: 'existing_property_owner_conflict', conflictCustomerIds: ['landlord-2'] });
    expect(propCards).toHaveLength(1);
  });

  test('blocks unverified realtor promotion onto a pre-existing buyer account, while allowing same-call retry or already-consented caller slot', async () => {
    const existingBuyer = {
      id: 'buyer-existing-1', first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com',
      service_contacts_consent_at: null,
    };
    const { db: blockDb, triageInserts: blockCards } = makeConflictDb({ buyerRows: [existingBuyer] });
    const blocked = await resolveRealtorBuyerCustomerTarget({
      db: blockDb, call: { id: 'call-stranger' }, v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111',
      extracted: { address_line1: '100 Sample Ln', city: 'Sarasota', zip: '34232' },
    });
    expect(blocked).toMatchObject({ promoted: false, conflict: true, reason: 'existing_buyer_requires_review', conflictCustomerIds: ['buyer-existing-1'] });
    expect(blockCards).toHaveLength(1);

    // Same-call retry (call_log.metadata.created_customer_id matches) links cleanly.
    const { db: retryDb } = makeConflictDb({ buyerRows: [existingBuyer] });
    const retryRes = await resolveRealtorBuyerCustomerTarget({
      db: retryDb, call: { id: 'call-1', metadata: { created_customer_id: 'buyer-existing-1' } },
      v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111',
      extracted: { address_line1: '100 Sample Ln', city: 'Sarasota', zip: '34232' },
    });
    expect(retryRes).toMatchObject({ promoted: true, conflict: false, existingBuyerCustomer: existingBuyer });

    // Repeat call from an already-consented service contact on the buyer account links ONLY when the telecom leg matches (never a dictated number).
    const consentedBuyer = {
      ...existingBuyer,
      service_contact_phone: '+15550111111',
      service_contacts_consent_at: '2026-12-14T12:00:00Z',
      service_preferences: { no_login_slot_phone_keys: ['5550111111'] },
    };
    const { db: dictatedCallerDb, triageInserts: dictatedCards } = makeConflictDb({ buyerRows: [consentedBuyer] });
    const dictatedRejected = await resolveRealtorBuyerCustomerTarget({
      db: dictatedCallerDb, call: { id: 'call-spoof', direction: 'inbound', from_phone: '+15550166666' },
      v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111',
      extracted: { phone: '+15550111111', address_line1: '100 Sample Ln', city: 'Sarasota', zip: '34232' },
    });
    expect(dictatedRejected).toMatchObject({ promoted: false, conflict: true, reason: 'existing_buyer_requires_review', conflictCustomerIds: ['buyer-existing-1'] });
    expect(dictatedCards).toHaveLength(1);

    const { db: repeatDb } = makeConflictDb({ buyerRows: [consentedBuyer] });
    const repeatRes = await resolveRealtorBuyerCustomerTarget({
      db: repeatDb, call: { id: 'call-2', direction: 'inbound', from_phone: '+15550111111' }, v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111',
      extracted: { address_line1: '100 Sample Ln', city: 'Sarasota', zip: '34232' },
    });
    expect(repeatRes).toMatchObject({ promoted: true, conflict: false, existingBuyerCustomer: consentedBuyer });

    // Promotion stays inactive when GATE_CALL_SECONDARY_CONTACT is off so arranger/listing contacts are never discarded.
    process.env.GATE_CALL_SECONDARY_CONTACT = 'false';
    expect(await resolveRealtorBuyerCustomerTarget({
      db: repeatDb, call: { id: 'call-2', direction: 'inbound', from_phone: '+15550111111' }, v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111',
      extracted: { address_line1: '100 Sample Ln', city: 'Sarasota', zip: '34232' },
    })).toEqual({ promoted: false, conflict: false });
    process.env.GATE_CALL_SECONDARY_CONTACT = 'true';

    // Third-party slot phone with no_login_slot_phone_keys CANNOT log in via contactSlotMayLogIn unless holder-attested.
    expect(contactSlotMayLogIn(consentedBuyer, '5550111111')).toBe(false);
    expect(contactSlotMayLogIn({
      ...consentedBuyer,
      service_preferences: { no_login_slot_phone_keys: ['5550111111'], login_attested_phone_keys: ['5550111111'] },
    }, '5550111111')).toBe(true);
    expect(withServerOwnedPrefs({ no_login_slot_phone_keys: ['5550111111'] }, { interior_spray: true }))
      .toEqual({ interior_spray: true, no_login_slot_phone_keys: ['5550111111'] });

    // Later promoted calls atomically append no_login_slot_phone_keys on slot write (with or without holdPhone).
    const rawMock = { raw: (sql, bindings) => ({ sql, bindings }) };
    const slotPatch = buildSecondarySlotServicePrefsPatch({
      conn: rawMock, customer: consentedBuyer, contact: { phone: '+15550177777' },
      serviceContactSlots: [{ phone: 'service_contact_phone' }], holdPhone: false, clearConsent: false, blockContactLogin: true,
    });
    expect(slotPatch.service_preferences.sql).toContain("'{no_login_slot_phone_keys}'");
    expect(slotPatch.service_preferences.bindings).toEqual(['5550177777']);
    const heldSlotPatch = buildSecondarySlotServicePrefsPatch({
      conn: rawMock, customer: consentedBuyer, contact: { phone: '+15550177777' },
      serviceContactSlots: [{ phone: 'service_contact_phone' }], holdPhone: true, clearConsent: false, blockContactLogin: true,
    });
    expect(heldSlotPatch.service_preferences.sql).toContain("'{unconsented_slot_phone_keys}'");
    expect(heldSlotPatch.service_preferences.sql).toContain("'{no_login_slot_phone_keys}'");
    expect(heldSlotPatch.service_preferences.bindings).toEqual(['5550177777', '["5550111111"]', '5550177777']);
  });

  test('fails closed on ambiguous buyer phone or DB lookup error', async () => {
    const { db } = makeConflictDb({ buyerRows: [{ id: 'b1' }, { id: 'b2' }] });
    expect(await resolveRealtorBuyerCustomerTarget({
      db, v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111', extracted: { address_line1: '100 Sample Ln' },
    })).toEqual({ promoted: false, conflict: true, reason: 'buyer_phone_ambiguous' });

    const { db: conflictBuyerDb, triageInserts: buyerConflictCards } = makeConflictDb({
      buyerRows: [{ id: 'unrelated-1', first_name: 'Different', last_name: 'Person', email: 'other@example.com' }],
    });
    expect(await resolveRealtorBuyerCustomerTarget({
      db: conflictBuyerDb, call: { id: 'call-9' }, v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111', extracted: { address_line1: '100 Sample Ln' },
    })).toMatchObject({ promoted: false, conflict: true, reason: 'buyer_phone_identity_conflict', conflictCustomerIds: ['unrelated-1'] });
    expect(buyerConflictCards).toHaveLength(1);

    const { db: truncatedDb } = makeConflictDb({ ownerCandidates: Array.from({ length: 500 }, (_, i) => ({ id: `c-${i}` })) });
    expect(await findConflictingPropertyOwner(truncatedDb, { address: { address_line1: '100 Sample Ln' } }))
      .toEqual({ conflict: true, conflictCustomerIds: [], reason: 'owner_lookup_truncated' });

    const errDb = jest.fn(() => { throw new Error('db down'); });
    expect(await resolveRealtorBuyerCustomerTarget({
      db: errDb, v2Extraction: makeRodentExtraction(), contactPhone: '+15550111111', extracted: { address_line1: '100 Sample Ln' },
      logger: { warn: jest.fn() },
    })).toEqual({ promoted: false, conflict: true, reason: 'lookup_failed' });
  });

  test('creates buyer customer with primary notify prefs, puts realtor in slot 1 and listing agent in slot 2, and handles repeat realtor & claimLost', async () => {
    const insertedCustomers = [];
    const prefUpdates = [];
    const lockCalls = [];
    let callLogUpdateReturn = 1;
    let underLockBuyerRows = [];
    const makeCreateDb = () => {
      const trx = jest.fn((table) => {
        if (table === 'customers') {
          return {
            whereNull: () => ({ whereRaw: () => ({ select: async () => underLockBuyerRows }) }),
            where: (w) => (w === 'active'
              ? { whereNull: () => ({ where: () => ({ whereRaw: () => ({ limit: () => ({ select: async () => [] }) }) }) }) }
              : { first: async () => null }),
            insert: (row) => {
              const created = { id: 'buyer-new-1', ...row };
              insertedCustomers.push(created);
              return { returning: async () => [created] };
            },
          };
        }
        if (table === 'customer_properties as cp') {
          return { join: () => ({ where: () => ({ where: () => ({ whereNull: () => ({ where: () => ({ whereRaw: () => ({ limit: () => ({ select: async () => [] }) }) }) }) }) }) }) };
        }
        if (table === 'call_log') return { where: () => ({ update: async () => callLogUpdateReturn }) };
        throw new Error(`unexpected trx table ${table}`);
      });
      trx.raw = (sql, bindings) => {
        if (String(sql).includes('pg_advisory_xact_lock')) lockCalls.push({ sql, bindings });
        return sql;
      };
      const db = jest.fn((table) => {
        if (table === 'customers') {
          return {
            whereNull: () => ({ whereRaw: () => ({ select: async () => [] }) }),
            where: (w) => (w === 'active'
              ? { whereNull: () => ({ where: () => ({ whereRaw: () => ({ limit: () => ({ select: async () => [] }) }) }) }) }
              : { first: async () => ({ id: 'realtor-existing-1', phone: '+15550111111' }) }),
          };
        }
        if (table === 'customer_properties as cp') {
          return { join: () => ({ where: () => ({ where: () => ({ whereNull: () => ({ where: () => ({ whereRaw: () => ({ limit: () => ({ select: async () => [] }) }) }) }) }) }) }) };
        }
        if (table === 'scheduled_services') return { where: () => ({ whereNot: () => ({ first: async () => null }) }) };
        if (table === 'notification_prefs') return { where: (w) => ({ update: async (p) => { prefUpdates.push({ w, p }); return 1; } }) };
        if (table === 'triage_items') return { insert: () => ({ onConflict: () => ({ ignore: async () => 1 }) }) };
        throw new Error(`unexpected table ${table}`);
      });
      db.raw = (sql) => sql;
      db.transaction = async (fn) => fn(trx);
      return db;
    };

    const baseOpts = () => ({
      db: makeCreateDb(),
      call: { id: 'call-1', to_phone: '+15550100001', from_phone: '+15550111111', direction: 'inbound' },
      procToken: 'tok-1',
      customerId: 'realtor-existing-1',
      extracted: { first_name: 'Sample', last_name: 'Realtor', email: 'realtor@example.com', address_line1: '100 Sample Ln', city: 'Sarasota', state: 'FL', zip: '34232' },
      v2Extraction: makeRodentExtraction(),
      secondaryContacts: [
        { first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com', role: 'home_buyer', is_billing_party: true, wants_notifications: true },
        { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777', email: 'listing@example.com', role: 'real_estate_agent', is_billing_party: false, wants_notifications: true },
      ],
      contactPhone: '+15550111111',
      backfillLinkedCustomerFromExtraction: jest.fn(),
      resolveLocation: () => ({ id: 1 }),
      twilioNumbers: { findByNumber: () => null },
      applyContactNormalization: (x) => x,
      capitalizeName: (s) => s,
      logger: { info: jest.fn(), warn: jest.fn() },
    });

    const res = await createOrLinkPromotedBuyerCustomer(baseOpts());
    expect(res).toMatchObject({ promoted: true, conflict: false, customerId: 'buyer-new-1', createdCustomerFromCall: true });
    const adminCustomersMod = require('../routes/admin-customers');
    expect(adminCustomersMod.ensureCustomerAccount).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ phone: '+15550199999', email: 'buyer@example.com', matchEmail: true }),
    );
    expect(lockCalls.map((l) => l.sql)).toEqual([
      expect.stringContaining("hashtext('twilio_21610')"),
      expect.stringContaining("hashtext('call-realtor-buyer-property')"),
    ]);
    expect(lockCalls[0].bindings).toEqual(['+15550199999']);
    expect(lockCalls[1].bindings[0]).toBe('100samplelane34232');
    expect(insertedCustomers[0]).toMatchObject({ first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com' });
    expect(JSON.parse(insertedCustomers[0].service_preferences)).toEqual({ no_login_slot_phone_keys: ['5550111111', '5550177777'] });
    expect(prefUpdates[0]).toMatchObject({ w: { customer_id: 'buyer-new-1' }, p: expect.objectContaining({ appointment_notify_primary: true, service_report_notify_primary: true }) });
    expect(res.secondaryContacts).toHaveLength(2);
    expect(res.secondaryContacts[0]).toMatchObject({ first_name: 'Sample', last_name: 'Realtor', phone: '+15550111111', caller_own_consent: true, is_billing_party: false });
    expect(res.secondaryContacts[1]).toMatchObject({ first_name: 'Listing', last_name: 'Agent', phone: '+15550177777' });

    // Real ensureCustomerAccount with matchEmail:true rejects an existing email paired with a different phone (409 EMAIL_MATCH_CONFIRM).
    const realAdminCustomers = jest.requireActual('../routes/admin-customers');
    const existingByEmail = { id: 'cust-email-owner', account_id: 'acct-existing-email', first_name: 'Other', last_name: 'Person', phone: '+15550133333', email: 'buyer@example.com' };
    const emailLookupTrx = jest.fn((table) => {
      if (table === 'customers') {
        return {
          whereRaw: (sql) => {
            const isEmail = String(sql).includes('email');
            return {
              whereNull: () => ({
                orderBy: () => ({
                  orderBy: () => (isEmail ? Promise.resolve([existingByEmail]) : ({ first: async () => null })),
                }),
              }),
            };
          },
        };
      }
      if (table === 'customer_accounts') return { whereRaw: () => ({ first: async () => null }) };
      throw new Error(`unexpected real lookup table ${table}`);
    });
    await expect(realAdminCustomers.ensureCustomerAccount(emailLookupTrx, {
      firstName: 'Sample', lastName: 'Buyer', phone: '+15550199999', email: 'buyer@example.com', matchEmail: true,
    })).rejects.toMatchObject({ statusCode: 409, code: 'EMAIL_MATCH_CONFIRM', match: expect.objectContaining({ accountId: 'acct-existing-email' }) });

    // Concurrent admin/email account match inside ensureCustomerAccount fails closed without inserting.
    const adminCustomers = require('../routes/admin-customers');
    const insertCountBeforeAcct = insertedCustomers.length;
    adminCustomers.ensureCustomerAccount.mockRejectedValueOnce(Object.assign(new Error('match'), { statusCode: 409, code: 'EMAIL_MATCH_CONFIRM', match: { id: 'existing-email-cust' } }));
    const emailConflictRes = await createOrLinkPromotedBuyerCustomer(baseOpts());
    expect(emailConflictRes).toMatchObject({ promoted: false, conflict: true, reason: 'existing_buyer_requires_review', conflictCustomerIds: ['existing-email-cust'] });
    expect(insertedCustomers).toHaveLength(insertCountBeforeAcct);

    // Concurrent worker inserting the same buyer between lookup and lock prevents duplicate profile creation.
    const insertCountBeforeRace = insertedCustomers.length;
    underLockBuyerRows = [{ id: 'buyer-concurrent-1', first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com' }];
    const raceRes = await createOrLinkPromotedBuyerCustomer(baseOpts());
    expect(raceRes).toMatchObject({ promoted: false, conflict: true, reason: 'existing_buyer_requires_review', conflictCustomerIds: ['buyer-concurrent-1'] });
    expect(insertedCustomers).toHaveLength(insertCountBeforeRace);
    underLockBuyerRows = [];

    callLogUpdateReturn = 0;
    expect(await createOrLinkPromotedBuyerCustomer(baseOpts())).toEqual({ promoted: false, conflict: false, claimLost: true });

    // Dictated callback number differing from inbound ANI does NOT receive caller_own_consent.
    callLogUpdateReturn = 1;
    const dictatedOpts = baseOpts();
    dictatedOpts.call.from_phone = '+15550122222';
    const dictatedRes = await createOrLinkPromotedBuyerCustomer(dictatedOpts);
    expect(dictatedRes.secondaryContacts[0].caller_own_consent).toBe(false);

    // Realtor Rodent Inspection MUST block booking if promotion failed or catalog resolved to non-rodent/Waves Assessment.
    const ext = makeRodentExtraction();
    expect(rodentArrangerBookingBlocked({ extraction: ext, buyerPromotedAsCustomer: false, catalogRow: { name: 'Rodent Inspection Service' } })).toBe(true);
    expect(rodentArrangerBookingBlocked({ extraction: ext, buyerPromotedAsCustomer: true, catalogRow: { name: 'Waves Assessment' } })).toBe(true);
    expect(rodentArrangerBookingBlocked({ extraction: ext, buyerPromotedAsCustomer: true, catalogRow: { name: 'Rodent Inspection Service' }, forceAssessment: true })).toBe(true);
    expect(rodentArrangerBookingBlocked({ extraction: ext, buyerPromotedAsCustomer: true, catalogRow: { name: 'Rodent Inspection Service' } })).toBe(false);
  });

  test('confirms promoted realtor caller opt-in without overwriting declined, routes buyer SMS directly, and wires processor guards', async () => {
    const upserts = [];
    const makeOptinDb = (existingStatus) => {
      const db = jest.fn(() => ({
        where: () => ({ first: async () => (existingStatus ? { status: existingStatus } : null) }),
        insert: (row) => { upserts.push(row); return { onConflict: () => ({ merge: async () => 1 }) }; },
      }));
      db.raw = (sql) => sql;
      return db;
    };

    const callerEntry = { phone: '+15550111111', caller_own_consent: true };
    const restoreConfirmedPhone = jest.fn(async () => {});
    expect(await confirmPromotedCallerServiceContactOptin(makeOptinDb(null), {
      customerId: 'buyer-1', secondaryEntry: callerEntry, persistResult: 'skipped_phone_on_record', v2DoNotContact: false, canSmsCaller: true, restoreConfirmedPhone,
    })).toBe(true);
    expect(upserts[0]).toMatchObject({ customer_id: 'buyer-1', phone_key: '5550111111', status: 'confirmed', requested_by: CALLER_REALTOR_OPTIN_SOURCE });
    expect(restoreConfirmedPhone).toHaveBeenCalledWith('buyer-1', '5550111111');

    restoreConfirmedPhone.mockClear();
    expect(await confirmPromotedCallerServiceContactOptin(makeOptinDb('declined'), {
      customerId: 'buyer-1', secondaryEntry: callerEntry, persistResult: 'written', v2DoNotContact: false, canSmsCaller: true, restoreConfirmedPhone,
    })).toBe(false);
    expect(restoreConfirmedPhone).not.toHaveBeenCalled();

    const projected = projectBuyerContact(
      { promoted: true, buyer: { firstName: 'Sample', lastName: 'Buyer', phoneE164: '+15550199999', email: 'buyer@example.com' } },
      { first_name: 'Sample', last_name: 'Realtor', phone: '+15550111111', email: 'realtor@example.com', city: 'Sarasota' },
      '+15550111111',
    );
    expect(projected).toEqual({
      contactExtracted: { first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com', city: 'Sarasota' },
      contactPhone: '+15550199999',
    });
    expect(projectBuyerContact({ promoted: false }, { email: 'realtor@example.com' }, '+15550111111')).toEqual({
      contactExtracted: { email: 'realtor@example.com' }, contactPhone: '+15550111111',
    });
    expect(await confirmPromotedCallerServiceContactOptin(makeOptinDb(null), {
      customerId: 'buyer-1', secondaryEntry: callerEntry, persistResult: 'written', v2DoNotContact: true, canSmsCaller: true,
    })).toBe(false);

    expect(resolveImpliedSmsRouting({
      v2SmsClearedByImpliedConsent: true, smsPhone: '+15550199999', contactPhone: '+15550111111', buyerPromotedAsCustomer: true,
    })).toEqual({ smsTargetIsInboundAni: false, redirectImpliedToAni: false, holdImpliedSmsLeg: false, smsRecipient: '+15550199999' });
    expect(resolveImpliedSmsRouting({
      v2SmsClearedByImpliedConsent: true, smsPhone: '+15550199999', contactPhone: '+15550111111', buyerPromotedAsCustomer: false,
    })).toEqual({ smsTargetIsInboundAni: false, redirectImpliedToAni: true, holdImpliedSmsLeg: false, smsRecipient: '+15550111111' });

    expect(shouldSkipCrossCustomerSlotCheck({ phone: '+15550111111' }, true)).toBe(true);
    expect(shouldSkipCrossCustomerSlotCheck({ phone: '+15550111111' }, false)).toBe(false);
    expect(effectiveSecondarySmsConsent(false, callerEntry, true)).toBe(true);
    expect(effectiveSecondarySmsConsent(false, { phone: '+15550177777' }, true)).toBe(false);

    // Same-call confirmation fan-out includes ONLY the verified, consented promoted caller under implied consent (never other secondary contacts).
    const fanoutCandidates = [
      { phone: '+15550199999', role: 'primary' },
      { phone: '+15550111111', role: 'service_contact' },
      { phone: '+15550177777', role: 'service_contact_2' },
    ];
    expect(selectSameCallConfirmationExtraContacts({
      contacts: fanoutCandidates, v2SmsConsentExplicit: false, promotedCallerConfirmedKey: '5550111111',
      smsPhone: '+15550199999', optinClaimFailedPhones: new Set(),
    })).toEqual([{ phone: '+15550111111', role: 'service_contact' }]);
    expect(selectSameCallConfirmationExtraContacts({
      contacts: fanoutCandidates, v2SmsConsentExplicit: false, promotedCallerConfirmedKey: null,
      smsPhone: '+15550199999', optinClaimFailedPhones: new Set(),
    })).toEqual([]);
    expect(selectSameCallConfirmationExtraContacts({
      contacts: fanoutCandidates, v2SmsConsentExplicit: true, promotedCallerConfirmedKey: null,
      smsPhone: '+15550199999', optinClaimFailedPhones: new Set(['5550177777']),
    })).toEqual([{ phone: '+15550111111', role: 'service_contact' }]);

    // PR 1A compatibility: when buyer IS the promoted customer, findDistinctUnresolvedBillingParty returns null (never false-holds buyer's own AutoPay).
    const { findDistinctUnresolvedBillingParty } = require('../services/call-billing-payer-guard');
    expect(findDistinctUnresolvedBillingParty({
      effectivePayerId: null,
      v2Extraction: makeRodentExtraction(),
      secondaryContacts: [{ first_name: 'Sample', last_name: 'Realtor', phone: '+15550111111', is_billing_party: false }],
      customer: { first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com' },
    })).toBeNull();

    const procSrc = fs.readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    expect(procSrc).toContain('if (promotedBuyer.claimLost) return abandonToPeer(\'promoted buyer creation\');');
    expect(procSrc).toContain('projectBuyerContact(promotedBuyer, extracted, phone)');
    expect(procSrc).toContain('selectSameCallConfirmationExtraContacts({');
    expect(procSrc).toContain('phoneReuseStillValidOnLockedRow(lockedLead, { phone: customerPhone, ...sameCallEligibility })');
    expect(procSrc).toContain("beehiivResult = { skipped: 'promoted_buyer_no_marketing' }");
    expect(procSrc).toContain('!isMarinTranscriptOnlyCall && !newsletterCandidate && !buyerPromotedAsCustomer');
    expect(procSrc).toContain('email: customerExtracted.email,');
    expect(procSrc).toContain('buyerPromotedAsCustomer ? null : await resolveCallBillingPayer');
    expect(procSrc).toContain('confirmPromotedCallerServiceContactOptin(db,');
    expect(procSrc).toContain('resolveImpliedSmsRouting({');
  });
});
