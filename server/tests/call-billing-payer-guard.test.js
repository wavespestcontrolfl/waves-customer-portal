// Guard tests for billing-party payer-veto and card-request fail-closed guards (owner 2026-12-14).

const savedGatePayer = process.env.GATE_CALL_PAYER_LINKING;
const savedGateSec = process.env.GATE_CALL_SECONDARY_CONTACT;
process.env.GATE_CALL_PAYER_LINKING = 'true';
process.env.GATE_CALL_SECONDARY_CONTACT = 'true';

afterAll(() => {
  if (savedGatePayer === undefined) delete process.env.GATE_CALL_PAYER_LINKING;
  else process.env.GATE_CALL_PAYER_LINKING = savedGatePayer;
  if (savedGateSec === undefined) delete process.env.GATE_CALL_SECONDARY_CONTACT;
  else process.env.GATE_CALL_SECONDARY_CONTACT = savedGateSec;
});

jest.mock('../services/payer', () => ({
  findOrCreatePayerByEmail: jest.fn(async ({ apEmail }) => ({ payer: { id: 99, ap_email: apEmail } })),
  resolveForInvoice: jest.fn(async () => null),
}));

const {
  UNRESOLVED_BILLING_PARTY_FLAG,
  resolveCallerEmailsForPayerCheck,
  findDistinctUnresolvedBillingParty,
  persistUnresolvedBillingHoldInTrx,
  holdCardRequestIfBillingPartyUnresolved,
  checkOpenUnresolvedBillingPartyHold,
} = require('../services/call-billing-payer-guard');
const proc = require('../services/call-recording-processor');
const PayerService = require('../services/payer');

describe('resolveCallerEmailsForPayerCheck + resolveCallBillingPayer (Dec 10 live miss)', () => {
  afterEach(() => PayerService.findOrCreatePayerByEmail.mockClear());

  test('scrubbed buyer email does NOT veto payer linking when buyer is a distinct person', async () => {
    const buyer = {
      first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999',
      email: 'buyer@example.com', role: 'home_buyer', is_billing_party: true,
    };
    const callerEmails = resolveCallerEmailsForPayerCheck({
      callerEmailPreScrub: 'buyer@example.com', extractedEmail: null, v2CallerEmail: null,
      callerPhone: '+15550101234', callerPhones: ['+15550101234'],
      callerFirstName: 'Realtor', callerLastName: 'Caller', secondaryContacts: [buyer],
    });
    expect(callerEmails).toEqual([]);
    const payerId = await proc._test.resolveCallBillingPayer([buyer], null, { emails: callerEmails, phones: ['+15550101234'] });
    expect(payerId).toBe(99);
    expect(PayerService.findOrCreatePayerByEmail).toHaveBeenCalledWith(
      expect.objectContaining({ apEmail: 'buyer@example.com', displayName: 'Sample Buyer' }),
    );
  });

  test('preserves email veto when self-paying caller supplies an alternate phone under their own name', async () => {
    const altPhoneSelf = {
      first_name: 'Self', last_name: 'Caller', phone: '+15550199999',
      email: 'self@example.com', is_billing_party: true,
    };
    const callerEmails = resolveCallerEmailsForPayerCheck({
      callerEmailPreScrub: 'self@example.com', extractedEmail: null, v2CallerEmail: null,
      callerPhone: '+15550101234', callerPhones: ['+15550101234'],
      callerFirstName: 'Self', callerLastName: 'Caller', secondaryContacts: [altPhoneSelf],
    });
    expect(callerEmails).toContain('self@example.com');
    const payerId = await proc._test.resolveCallBillingPayer([altPhoneSelf], null, { emails: callerEmails, phones: ['+15550101234'] });
    expect(payerId).toBeNull();
    expect(PayerService.findOrCreatePayerByEmail).not.toHaveBeenCalled();
  });

  test('preserves email veto when caller name is missing or V2 attributed email to caller', () => {
    const cand = { first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'ambig@example.com', is_billing_party: true };
    expect(resolveCallerEmailsForPayerCheck({
      callerEmailPreScrub: 'ambig@example.com', extractedEmail: null, v2CallerEmail: null,
      callerPhone: '+15550101234', callerFirstName: null, callerLastName: null, secondaryContacts: [cand],
    })).toContain('ambig@example.com');

    expect(resolveCallerEmailsForPayerCheck({
      callerEmailPreScrub: 'shared@example.com', extractedEmail: null, v2CallerEmail: 'shared@example.com',
      callerPhone: '+15550101234', callerFirstName: 'Caller', callerLastName: 'One',
      secondaryContacts: [{ ...cand, email: 'shared@example.com' }],
    })).toContain('shared@example.com');

    // A raw V2 contact identifying the caller at the same email keeps the self-pay veto even if merged list dropped it.
    expect(resolveCallerEmailsForPayerCheck({
      callerEmailPreScrub: 'self@example.com', extractedEmail: null, v2CallerEmail: null,
      callerPhone: '+15550101234', callerFirstName: 'Caller', callerLastName: 'One',
      secondaryContacts: [{ first_name: 'Other', last_name: 'Person', phone: '+15550199999', email: 'self@example.com', is_billing_party: true }],
      v2CanonicalExtraction: {
        secondary_contacts: [{ first_name: 'Caller', last_name: 'One', phone_e164: '+15550101234', email: 'self@example.com', is_billing_party: true }],
      },
    })).toContain('self@example.com');
  });
});

describe('findDistinctUnresolvedBillingParty (role-agnostic card-request fail-closed guard)', () => {
  test('holds card request for realtor buyer, parent paying for adult child, landlord without email, surname-only payer, and shared phone/email under conflicting names', () => {
    expect(findDistinctUnresolvedBillingParty({
      secondaryContacts: [{ first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com', role: 'home_buyer', is_billing_party: true }],
      customer: { first_name: 'Realtor', last_name: 'Caller', phone: '+15550101234', email: null },
    })).toMatchObject({ displayName: 'Sample Buyer', reason: 'payer_not_linked' });

    expect(findDistinctUnresolvedBillingParty({
      secondaryContacts: [{ first_name: 'Parent', last_name: 'Caller', phone: '+15550101234', email: 'parent@example.com', role: 'family_member', is_billing_party: true }],
      customer: { first_name: 'Adult', last_name: 'Child', phone: '+15550188888', email: 'child@example.com' },
    })).toMatchObject({ displayName: 'Parent Caller', reason: 'payer_not_linked' });

    expect(findDistinctUnresolvedBillingParty({
      secondaryContacts: [{ first_name: 'Owner', last_name: 'Landlord', phone: '+15550188888', email: null, role: 'landlord', is_billing_party: true }],
      customer: { first_name: 'Renter', last_name: 'Tenant', phone: '+15550101234', email: 'renter@example.com' },
    })).toMatchObject({ displayName: 'Owner Landlord', reason: 'billing_party_missing_email' });

    expect(findDistinctUnresolvedBillingParty({
      secondaryContacts: [{ first_name: null, last_name: 'Smith', phone: null, email: null, role: 'family_member', is_billing_party: true }],
      customer: { first_name: 'Alex', last_name: 'Smith', phone: '+15550188888', email: 'alex@example.com' },
    })).toMatchObject({ displayName: 'Smith', reason: 'billing_party_missing_email' });

    expect(findDistinctUnresolvedBillingParty({
      secondaryContacts: [{ first_name: 'Sample', last_name: 'Buyer', phone: '+15550101234', email: 'office@example.com', role: 'home_buyer', is_billing_party: true }],
      customer: { first_name: 'Realtor', last_name: 'Caller', phone: '+15550101234', email: 'office@example.com' },
    })).toMatchObject({ displayName: 'Sample Buyer', reason: 'payer_not_linked' });
  });

  test('does NOT hold when the booked customer IS the paying party', () => {
    expect(findDistinctUnresolvedBillingParty({
      secondaryContacts: [{ first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com', is_billing_party: true }],
      customer: { first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com' },
    })).toBeNull();
  });
});

describe('persistUnresolvedBillingHoldInTrx + holdCardRequestIfBillingPartyUnresolved + checkOpenUnresolvedBillingPartyHold', () => {
  const makePersistDb = () => {
    const updates = [];
    const triageInserts = [];
    const db = jest.fn((table) => {
      if (table === 'scheduled_services') return { where: (w) => ({ update: async (patch) => { updates.push({ where: w, patch }); return 1; } }) };
      if (table === 'triage_items') return { insert: (row) => { triageInserts.push(row); return { onConflict: () => ({ ignore: async () => 1 }) }; } };
      throw new Error(`unexpected table ${table}`);
    });
    db.raw = (sql) => sql;
    return { db, updates, triageInserts };
  };

  const baseArgs = () => ({
    scheduledServiceId: 'v1', call: { id: 'call-1' },
    secondaryContacts: [{ first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com', role: 'home_buyer', is_billing_party: true }],
    customer: { id: 'c1', first_name: 'Realtor', last_name: 'Caller', phone: '+15550101234', payer_id: 77 },
    callSid: 'CA123', maskSid: (s) => s, safeErrorToken: (v) => String(v || ''), logger: { warn: jest.fn(), error: jest.fn() },
  });

  test('persists durable hold atomically when effective payer is inactive/overridden or lookup fails, and propagates write errors', async () => {
    const { db, updates, triageInserts } = makePersistDb();
    const holdState = {};
    expect(await persistUnresolvedBillingHoldInTrx({ ...baseArgs(), trx: db, resolveForInvoice: jest.fn(async () => null), holdState })).toBe(true);
    expect(holdState.persistedInTrx).toBe(true);
    expect(updates).toEqual([{ where: { id: 'v1' }, patch: { call_sms_cleared_at: null, call_sms_cleared_recipient: null } }]);
    expect(triageInserts[0]).toMatchObject({ call_log_id: 'call-1', reason_code: UNRESOLVED_BILLING_PARTY_FLAG, category: 'billing_review' });

    const brokenDb = jest.fn((table) => {
      if (table === 'scheduled_services') return { where: () => ({ update: async () => 1 }) };
      if (table === 'triage_items') return { insert: () => ({ onConflict: () => ({ ignore: async () => { throw new Error('triage write failed'); } }) }) };
      throw new Error(`unexpected table ${table}`);
    });
    brokenDb.raw = (sql) => sql;
    await expect(persistUnresolvedBillingHoldInTrx({ ...baseArgs(), trx: brokenDb, resolveForInvoice: jest.fn(async () => null) })).rejects.toThrow('triage write failed');
    await expect(holdCardRequestIfBillingPartyUnresolved({ ...baseArgs(), db: brokenDb, notifyAdmin: jest.fn(), resolveForInvoice: jest.fn(async () => null) })).rejects.toMatchObject({ abortProcessing: true });

    const notifyAdmin = jest.fn(async () => {});
    expect(await holdCardRequestIfBillingPartyUnresolved({ ...baseArgs(), db, notifyAdmin, resolveForInvoice: jest.fn(async () => ({ payerId: 77 })) })).toBe(false);
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  test('checkOpenUnresolvedBillingPartyHold matches visit or deferred source_call_log_id lookup and fails closed on DB error', async () => {
    const openRows = [{ id: 't1', call_log_id: 'call-9', payload: JSON.stringify({ scheduled_service_id: 'v1' }) }];
    const okDb = jest.fn((table) => {
      if (table === 'scheduled_services') return { where: () => ({ first: async () => ({ id: 'v-followup', source_call_log_id: 'call-9' }) }) };
      return { where: () => ({ whereIn: () => ({ select: async () => openRows }) }) };
    });
    expect(await checkOpenUnresolvedBillingPartyHold(okDb, { id: 'v1', source_call_log_id: null })).toBe('unresolved_billing_party_hold');
    expect(await checkOpenUnresolvedBillingPartyHold(okDb, { id: 'v-followup' })).toBe('unresolved_billing_party_hold');
    expect(await checkOpenUnresolvedBillingPartyHold(okDb, { id: 'v2', source_call_log_id: 'call-other' })).toBeNull();

    const failDb = jest.fn(() => ({ where: () => ({ whereIn: () => ({ select: async () => { throw new Error('timeout'); } }) }) }));
    expect(await checkOpenUnresolvedBillingPartyHold(failDb, { id: 'v1', source_call_log_id: null }, { error: jest.fn() })).toBe('unresolved_billing_party_lookup_failed');
  });
});
