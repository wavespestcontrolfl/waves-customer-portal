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
  assertSelfPayVisitNotBillingHeld,
  assertInvoiceVisitNotBillingHeld,
  isPacketMemberLiveSelfPay,
  isVisitLiveSelfPayForCharge,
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
    const callLogUpdates = [];
    const rawCalls = [];
    const db = jest.fn((table) => {
      if (table === 'scheduled_services') return { where: (w) => ({ update: async (patch) => { updates.push({ where: w, patch }); return 1; } }) };
      if (table === 'triage_items') {
        return {
          insert: (row) => { triageInserts.push(row); return { onConflict: () => ({ ignore: async () => 1 }) }; },
          where: () => ({ whereIn: () => ({ count: () => ({ first: async () => ({ n: triageInserts.length }) }) }) }),
        };
      }
      if (table === 'call_log') return { where: (w) => ({ update: async (patch) => { callLogUpdates.push({ where: w, patch }); return 1; } }) };
      throw new Error(`unexpected table ${table}`);
    });
    db.raw = (...args) => { rawCalls.push(args); return args[0]; };
    return { db, updates, triageInserts, callLogUpdates, rawCalls };
  };

  const baseArgs = () => ({
    scheduledServiceId: 'v1', call: { id: 'call-1' },
    secondaryContacts: [{ first_name: 'Sample', last_name: 'Buyer', phone: '+15550199999', email: 'buyer@example.com', role: 'home_buyer', is_billing_party: true }],
    customer: { id: 'c1', first_name: 'Realtor', last_name: 'Caller', phone: '+15550101234', payer_id: 77 },
    callSid: 'CA123', maskSid: (s) => s, safeErrorToken: (v) => String(v || ''), logger: { warn: jest.fn(), error: jest.fn() },
  });

  test('persists durable hold atomically when effective payer is inactive/overridden or lookup fails, and propagates write errors', async () => {
    const { db, updates, triageInserts, callLogUpdates, rawCalls } = makePersistDb();
    const holdState = {};
    expect(await persistUnresolvedBillingHoldInTrx({ ...baseArgs(), trx: db, resolveForInvoice: jest.fn(async () => null), holdState })).toBe(true);
    expect(holdState.persistedInTrx).toBe(true);
    expect(updates).toEqual([{ where: { id: 'v1' }, patch: { call_sms_cleared_at: null, call_sms_cleared_recipient: null } }]);
    expect(triageInserts[0]).toMatchObject({ call_log_id: 'call-1', reason_code: UNRESOLVED_BILLING_PARTY_FLAG, category: 'billing_review' });
    expect(rawCalls.some((c) => String(c[0]).includes('pg_advisory_xact_lock'))).toBe(true);
    expect(callLogUpdates[0]).toMatchObject({ where: { id: 'call-1' }, patch: expect.objectContaining({ review_status: 'open' }) });

    const brokenDb = jest.fn((table) => {
      if (table === 'scheduled_services') return { where: () => ({ update: async () => 1 }) };
      if (table === 'triage_items') return { insert: () => ({ onConflict: () => ({ ignore: async () => { throw new Error('triage write failed'); } }) }) };
      throw new Error(`unexpected table ${table}`);
    });
    brokenDb.raw = (sql) => sql;
    await expect(persistUnresolvedBillingHoldInTrx({ ...baseArgs(), trx: brokenDb, resolveForInvoice: jest.fn(async () => null) })).rejects.toMatchObject({ abortProcessing: true });
    await expect(holdCardRequestIfBillingPartyUnresolved({ ...baseArgs(), db: brokenDb, raiseAdminAlert: jest.fn(), resolveForInvoice: jest.fn(async () => null) })).rejects.toMatchObject({ abortProcessing: true });

    const raiseAdminAlert = jest.fn(async () => {});
    expect(await holdCardRequestIfBillingPartyUnresolved({ ...baseArgs(), db, raiseAdminAlert, resolveForInvoice: jest.fn(async () => ({ payerId: 77 })) })).toBe(false);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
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

  test('SQL-filters billing hold by visit/source_call_log_id and enforces hold across charge and credit boundaries', async () => {
    const rawClauses = [];
    const orWheres = [];
    const sqlDb = jest.fn(() => {
      const q = {
        where: (arg) => {
          if (typeof arg === 'function') {
            arg.call({ whereRaw: (sql, vals) => rawClauses.push({ sql, vals }), orWhere: (w) => orWheres.push(w) });
          }
          return q;
        },
        whereIn: () => q,
        whereRaw: () => q,
        first: async () => ({ id: 't1' }),
      };
      return q;
    });
    await expect(assertSelfPayVisitNotBillingHeld(sqlDb, { id: 'v1', source_call_log_id: 'call-9' }, false, { error: jest.fn() }))
      .rejects.toMatchObject({ code: 'UNRESOLVED_BILLING_PARTY_HOLD' });
    expect(rawClauses).toEqual([{ sql: "payload->>'scheduled_service_id' = ?", vals: ['v1'] }]);
    expect(orWheres).toEqual([{ call_log_id: 'call-9' }]);
    await expect(assertSelfPayVisitNotBillingHeld(sqlDb, { id: 'v1', source_call_log_id: null }, true)).resolves.toBeUndefined();
    await expect(assertInvoiceVisitNotBillingHeld(sqlDb, { scheduled_service_id: 'v1' }, null, { error: jest.fn() }))
      .rejects.toMatchObject({ code: 'UNRESOLVED_BILLING_PARTY_HOLD' });
    await expect(assertInvoiceVisitNotBillingHeld(sqlDb, { scheduled_service_id: 'v1' }, 'v1')).resolves.toBeUndefined();

    const payerMod = require('../services/payer');
    const spy = jest.spyOn(payerMod, 'resolveForInvoice').mockResolvedValueOnce({ payerId: null });
    try {
      expect(await isVisitLiveSelfPayForCharge(sqlDb, { id: 'v1', customer_id: 'c1', source_call_log_id: 'call-9' }, { error: jest.fn() })).toBe(false);
    } finally {
      spy.mockRestore();
    }

    const packetSpy = jest.spyOn(payerMod, 'resolveForInvoice').mockResolvedValueOnce({ payerId: null });
    try {
      expect(await isPacketMemberLiveSelfPay(sqlDb, { id: 'c1' }, { id: 'v1', source_call_log_id: 'call-9' })).toBe(false);
    } finally {
      packetSpy.mockRestore();
    }

    let savepointUsed = false;
    const spDb = makePersistDb();
    spDb.db.transaction = async (fn) => { savepointUsed = true; return fn(spDb.db); };
    expect(await persistUnresolvedBillingHoldInTrx({
      ...baseArgs(), trx: spDb.db, resolveForInvoice: jest.fn(async () => { throw new Error('statement timeout'); }),
    })).toBe(true);
    expect(savepointUsed).toBe(true);
    expect(spDb.triageInserts).toHaveLength(1);

    const fs = require('fs');
    expect(fs.readFileSync(require.resolve('../services/stripe'), 'utf8')).toContain('assertSelfPayVisitNotBillingHeld(trx, lockedSvc, selfPayAccountScope, logger)');
    expect(fs.readFileSync(require.resolve('../services/customer-credit'), 'utf8')).toContain('assertSelfPayVisitNotBillingHeld(t, lockedSvc, false, logger)');
    expect(fs.readFileSync(require.resolve('../services/customer-credit'), 'utf8')).toContain('assertInvoiceVisitNotBillingHeld(t, invoice, requireSelfPayScheduledServiceId, logger)');
    expect(fs.readFileSync(require.resolve('../services/complete-scheduled-service'), 'utf8')).toContain('isVisitLiveSelfPayForCharge(db, svc, logger)');
    expect(fs.readFileSync(require.resolve('../services/visit-completion-payment'), 'utf8')).toContain('isPacketMemberLiveSelfPay(trx, customer, member)');
    const triageSrc = fs.readFileSync(require.resolve('../routes/admin-triage'), 'utf8');
    expect(triageSrc).toContain("'missing_first_name', 'unresolved_billing_party'");
    expect(triageSrc).toContain('unresolved_billing_party:');
  });
});
