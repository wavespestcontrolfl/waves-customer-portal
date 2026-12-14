// Guard tests for deferred visit-bound explicit-consent non-on-site opt-in asks (owner 2026-12-14).

const {
  EXPLICIT_OPTIN_NO_DEMOTE_SOURCE,
  REBINDABLE_PENDING_SQL,
  persistSecondaryWithExplicitOptinHold,
  queueExplicitOptinAsk,
  dispatchPendingExplicitOptinAsks,
  markUnhandledExplicitOptinAsks,
} = require('../services/call-explicit-optin-guard');

describe('persistSecondaryWithExplicitOptinHold + dispatchPendingExplicitOptinAsks (Dec 14 stray opt-in live miss)', () => {
  test('commits slot write and blocking ask_failed row in ONE transaction, skips orphan row when slot rejected, and propagates failures as abortProcessing', async () => {
    const inserts = [];
    const trx = jest.fn((table) => {
      if (table === 'recipient_optin') {
        return { insert: (row) => { inserts.push(row); return { onConflict: () => ({ ignore: async () => 1 }) }; } };
      }
      throw new Error(`unexpected table ${table}`);
    });
    const db = jest.fn();
    db.transaction = async (cb) => cb(trx);

    const written = await persistSecondaryWithExplicitOptinHold({
      persistCallSecondaryContact: jest.fn(async (_id, _entry, opts) => { expect(opts.conn).toBe(trx); return 'written'; }),
      customerId: 'c1',
      secondaryEntry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777', wants_notifications: true },
      persistOpts: { smsConsentExplicit: true },
      v2SmsConsentExplicit: true, onSitePreAsk: false, v2DoNotContact: false, isOnSiteRole: false,
      db, recipientOptin: { isOptinRailLive: async () => true },
    });
    expect(written).toBe('written');
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ phone_key: '5550177777', status: 'ask_failed', requested_by: EXPLICIT_OPTIN_NO_DEMOTE_SOURCE });

    // Rejected slot write (e.g. cross-customer collision) writes NO orphan ask_failed row.
    inserts.length = 0;
    const skipped = await persistSecondaryWithExplicitOptinHold({
      persistCallSecondaryContact: jest.fn(async () => 'skipped_phone_belongs_to_other_customer'),
      customerId: 'c1',
      secondaryEntry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777', wants_notifications: true },
      persistOpts: { smsConsentExplicit: true },
      v2SmsConsentExplicit: true, onSitePreAsk: false, v2DoNotContact: false, isOnSiteRole: false,
      db, recipientOptin: { isOptinRailLive: async () => true },
    });
    expect(skipped).toBe('skipped_phone_belongs_to_other_customer');
    expect(inserts).toHaveLength(0);

    await expect(persistSecondaryWithExplicitOptinHold({
      persistCallSecondaryContact: jest.fn(async () => { throw new Error('db write glitch'); }),
      customerId: 'c1',
      secondaryEntry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777', wants_notifications: true },
      persistOpts: { smsConsentExplicit: true },
      v2SmsConsentExplicit: true, onSitePreAsk: false, v2DoNotContact: false, isOnSiteRole: false,
      db, recipientOptin: { isOptinRailLive: async () => true },
    })).rejects.toMatchObject({ abortProcessing: true });
  });

  const makeMockDb = (customerRow) => {
    const upserts = [];
    const db = jest.fn((table) => {
      if (table === 'customers') return { where: () => ({ first: async () => customerRow }) };
      if (table === 'recipient_optin') {
        return { insert: (row) => { upserts.push(row); return { onConflict: () => ({ merge: async () => 1 }) }; } };
      }
      throw new Error(`unexpected table ${table}`);
    });
    db.raw = (sql) => sql;
    return { db, upserts };
  };

  test('skips dead visits completely; parks wait/unknown visits as visit-bound pending without dispatching', async () => {
    const claimRecipientOptins = jest.fn(async () => [{ phone: '+15550177777', visitId: 'v1' }]);
    const dispatchRecipientOptins = jest.fn(async () => ({ requested: 1 }));
    const { db } = makeMockDb({ id: 'c1', service_contact2_phone: '+15550177777' });
    const logger = { warn: jest.fn() };

    const deadRes = await dispatchPendingExplicitOptinAsks({
      pendingExplicitOptinAsks: [{ entry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777' } }],
      svc: { id: 'v1', service_address_line1: '100 Sample Ln', service_address_city: 'Bradenton' },
      customerId: 'c1', callSid: 'CA123', maskSid: (s) => s, db, logger,
      recipientOptin: { visitAskState: jest.fn(async () => ({ state: 'dead' })), claimRecipientOptins, dispatchRecipientOptins },
    });
    expect(deadRes).toEqual({ dispatched: 0, state: 'dead', handled: true });
    expect(claimRecipientOptins).not.toHaveBeenCalled();

    for (const state of ['wait', 'unknown']) {
      claimRecipientOptins.mockClear();
      const res = await dispatchPendingExplicitOptinAsks({
        pendingExplicitOptinAsks: [{ entry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777' } }],
        svc: { id: 'v1', service_address_line1: '100 Sample Ln', service_address_city: 'Bradenton' },
        customerId: 'c1', callSid: 'CA123', maskSid: (s) => s, db, logger,
        recipientOptin: { visitAskState: jest.fn(async () => ({ state })), claimRecipientOptins, dispatchRecipientOptins },
      });
      expect(res).toEqual({ dispatched: 0, state, handled: true });
      expect(claimRecipientOptins).toHaveBeenCalledWith(expect.objectContaining({
        visitId: 'v1',
        requestedBy: EXPLICIT_OPTIN_NO_DEMOTE_SOURCE,
      }));
      expect(dispatchRecipientOptins).not.toHaveBeenCalled();
    }
  });

  test('claims and dispatches opt-in SMS bound to visitId with no-demote marker once a confirmed live visit lands', async () => {
    const claimRecipientOptins = jest.fn(async () => [{ phone: '+15550177777', visitId: 'v1' }]);
    const dispatchRecipientOptins = jest.fn(async () => ({ requested: 1 }));
    const custRow = {
      id: 'c1', address_line1: '100 Sample Ln', city: 'Bradenton',
      service_contact_phone: '+15550166666', service_contact2_phone: '+15550177777', service_contact3_phone: null,
    };
    const { db } = makeMockDb(custRow);
    const logger = { warn: jest.fn() };
    const res = await dispatchPendingExplicitOptinAsks({
      pendingExplicitOptinAsks: [{ entry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777' } }],
      svc: { id: 'v1', service_address_line1: '200 Visit Rd', service_address_city: 'Sarasota' },
      customerId: 'c1', callSid: 'CA123', maskSid: (s) => s, db, logger,
      recipientOptin: { visitAskState: jest.fn(async () => ({ state: 'live' })), claimRecipientOptins, dispatchRecipientOptins },
    });
    expect(res).toEqual({ dispatched: 1, state: 'live', handled: true });
    expect(claimRecipientOptins).toHaveBeenCalledWith(expect.objectContaining({
      customer: custRow, priorPhones: ['+15550166666', null], propertyAddress: '200 Visit Rd, Sarasota',
      visitId: 'v1', requestedBy: EXPLICIT_OPTIN_NO_DEMOTE_SOURCE,
    }));
    expect(dispatchRecipientOptins).toHaveBeenCalledTimes(1);
  });

  test('parks durable visit-bound pending row (only rebinding undispatched lease-free rows) and propagates persistence failure with scrubbed logs', async () => {
    const { db, upserts } = makeMockDb({ id: 'c1', service_contact2_phone: '+15550177777' });
    const logger = { warn: jest.fn(), error: jest.fn() };
    const res = await dispatchPendingExplicitOptinAsks({
      pendingExplicitOptinAsks: [{ entry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777' } }],
      svc: { id: 'v1', service_address_line1: '100 Sample Ln', service_address_city: 'Bradenton' },
      customerId: 'c1', callSid: 'CA123', maskSid: (s) => s, db, logger,
      recipientOptin: {
        visitAskState: jest.fn(async () => ({ state: 'live' })),
        claimRecipientOptins: jest.fn(async () => { const e = new Error('leak +15550177777'); e.code = 'ECONNRESET'; throw e; }),
        dispatchRecipientOptins: jest.fn(),
      },
    });
    expect(res).toEqual({ dispatched: 0, state: 'live', handled: true });
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({ phone_key: '5550177777', status: 'pending', visit_id: 'v1', requested_by: EXPLICIT_OPTIN_NO_DEMOTE_SOURCE });
    expect(REBINDABLE_PENDING_SQL).toContain('recipient_optin.dispatched_at IS NULL');
    expect(logger.warn.mock.calls.map((c) => c[0]).join(' ')).not.toContain('5550177777');

    const failingDb = jest.fn((table) => {
      if (table === 'customers') return { where: () => ({ first: async () => ({ id: 'c1', service_contact2_phone: '+15550177777' }) }) };
      if (table === 'recipient_optin') return { insert: () => ({ onConflict: () => ({ merge: async () => { const e = new Error('insert failed 5550177777'); e.code = '23505'; throw e; } }) }) };
      throw new Error(`unexpected table ${table}`);
    });
    failingDb.raw = (sql) => sql;
    await expect(dispatchPendingExplicitOptinAsks({
      pendingExplicitOptinAsks: [{ entry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777' } }],
      svc: { id: 'v1', service_address_line1: '100 Sample Ln', service_address_city: 'Bradenton' },
      customerId: 'c1', callSid: 'CA123', maskSid: (s) => s, db: failingDb, logger,
      recipientOptin: {
        visitAskState: jest.fn(async () => ({ state: 'live' })),
        claimRecipientOptins: jest.fn(async () => { throw new Error('render glitch'); }),
        dispatchRecipientOptins: jest.fn(),
      },
    })).rejects.toMatchObject({ abortProcessing: true });
    expect(logger.error.mock.calls.map((c) => c[0]).join(' ')).not.toContain('5550177777');
  });
});

describe('queueExplicitOptinAsk (pre-booking durable hold without sending SMS)', () => {
  const makeOptinDb = (existingRow = null) => {
    const inserts = [];
    const db = jest.fn((table) => {
      if (table === 'recipient_optin') {
        return {
          where: () => ({ first: async () => existingRow }),
          insert: (row) => { inserts.push(row); return { onConflict: () => ({ ignore: async () => 1 }) }; },
        };
      }
      throw new Error(`unexpected table ${table}`);
    });
    return { db, inserts };
  };

  test('durably holds new slot phone as ask_failed and queues ask without calling dispatch', async () => {
    const { db, inserts } = makeOptinDb(null);
    const failed = new Set();
    const pending = [];
    const dispatchRecipientOptins = jest.fn();
    const res = await queueExplicitOptinAsk({
      customerId: 'c1',
      secondaryEntry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777' },
      optinClaimFailedPhones: failed,
      pendingExplicitOptinAsks: pending,
      db,
      recipientOptin: { isOptinRailLive: async () => true, dispatchRecipientOptins },
    });
    expect(res).toEqual({ queued: true, reason: 'awaiting_booking' });
    expect(failed.has('5550177777')).toBe(true);
    expect(pending).toHaveLength(1);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ phone_key: '5550177777', status: 'ask_failed', customer_id: 'c1' });
    expect(dispatchRecipientOptins).not.toHaveBeenCalled();
  });

  test('on a follow-up call, re-queues ask_failed and pending rows, skips grandfathered, and propagates DB error', async () => {
    for (const status of ['ask_failed', 'pending']) {
      const retryDb = makeOptinDb({ status });
      const failed = new Set();
      const pending = [];
      expect(await queueExplicitOptinAsk({
        customerId: 'c1',
        secondaryEntry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777' },
        persistResult: 'skipped_phone_on_record',
        optinClaimFailedPhones: failed,
        pendingExplicitOptinAsks: pending,
        db: retryDb.db,
        recipientOptin: { isOptinRailLive: async () => true },
      })).toEqual({ queued: true, reason: 'awaiting_booking' });
      expect(failed.has('5550177777')).toBe(true);
      expect(pending).toHaveLength(1);
    }

    const legacyDb = makeOptinDb(null);
    expect(await queueExplicitOptinAsk({
      customerId: 'c1',
      secondaryEntry: { first_name: 'Legacy', last_name: 'Contact', phone: '+15550177777' },
      persistResult: 'skipped_phone_on_record',
      optinClaimFailedPhones: new Set(),
      pendingExplicitOptinAsks: [],
      db: legacyDb.db,
      recipientOptin: { isOptinRailLive: async () => true },
    })).toEqual({ queued: false, reason: 'grandfathered' });

    const errInserts = [];
    const errDb = jest.fn(() => ({
      where: () => ({ first: async () => { throw new Error('read glitch 5550177777'); } }),
      insert: (row) => { errInserts.push(row); return { onConflict: () => ({ ignore: async () => 1 }) }; },
    }));
    const logger = { warn: jest.fn() };
    await expect(queueExplicitOptinAsk({
      customerId: 'c1',
      secondaryEntry: { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777' },
      persistResult: 'written',
      optinClaimFailedPhones: new Set(),
      pendingExplicitOptinAsks: [],
      callSid: 'CA123', maskSid: (s) => s, db: errDb, logger,
      recipientOptin: { isOptinRailLive: async () => true },
    })).rejects.toMatchObject({ abortProcessing: true });
    expect(errInserts).toHaveLength(1);
    expect(logger.warn.mock.calls.map((c) => c[0]).join(' ')).not.toContain('5550177777');
  });

  test('marks quiet-hours deferral, dead/disputed visits, and explicit-only no-booking cards accurately', async () => {
    const entry = { first_name: 'Listing', last_name: 'Agent', phone: '+15550177777' };
    const marks = [];
    const markOptinAsk = async (_e, status) => { marks.push(status); };

    const quietDb = jest.fn((table) => {
      if (table === 'customers') {
        return { where: () => ({ first: async () => ({ id: 'c1', service_contact_phone: '+15550177777', address_line1: '100 Sample Ln', city: 'Sarasota' }) }) };
      }
      return { where: () => ({ first: async () => ({ status: 'pending', dispatched_at: null }) }) };
    });
    const resQuiet = await dispatchPendingExplicitOptinAsks({
      pendingExplicitOptinAsks: [{ entry }],
      svc: { id: 'svc-1', service_address_line1: '100 Sample Ln', service_address_city: 'Sarasota' },
      customerId: 'c1', callSid: 'CA1', maskSid: (s) => s, db: quietDb, logger: { warn: jest.fn(), error: jest.fn() }, markOptinAsk,
      recipientOptin: {
        visitAskState: async () => ({ state: 'live' }),
        claimRecipientOptins: async () => [{ key: '5550177777', customerId: 'c1', visitId: 'svc-1' }],
        dispatchRecipientOptins: async () => 0,
      },
    });
    await new Promise((r) => setImmediate(r));
    expect(resQuiet.handled).toBe(true);
    expect(marks).toEqual(['dispatching', 'not_sent:deferred_retry']);

    marks.length = 0;
    const resDisputed = await dispatchPendingExplicitOptinAsks({
      pendingExplicitOptinAsks: [{ entry }],
      svc: { id: 'svc-1' }, disputeHeldReuse: true,
      customerId: 'c1', callSid: 'CA1', maskSid: (s) => s, db: quietDb, logger: { warn: jest.fn() }, markOptinAsk,
      recipientOptin: { visitAskState: async () => ({ state: 'live' }) },
    });
    expect(resDisputed).toEqual({ dispatched: 0, state: 'dispute_held', handled: true });
    expect(marks).toEqual(['not_sent:dispute_held']);

    marks.length = 0;
    const resDead = await dispatchPendingExplicitOptinAsks({
      pendingExplicitOptinAsks: [{ entry }],
      svc: { id: 'svc-1' },
      customerId: 'c1', callSid: 'CA1', maskSid: (s) => s, db: quietDb, logger: { warn: jest.fn() }, markOptinAsk,
      recipientOptin: { visitAskState: async () => ({ state: 'dead' }) },
    });
    expect(resDead).toEqual({ dispatched: 0, state: 'dead', handled: true });
    expect(marks).toEqual(['not_sent:visit_dead']);

    marks.length = 0;
    const uncertainDb = jest.fn((table) => {
      if (table === 'customers') {
        return { where: () => ({ first: async () => ({ id: 'c1', service_contact_phone: '+15550177777', address_line1: '100 Sample Ln', city: 'Sarasota' }) }) };
      }
      return { where: () => ({ first: async () => ({ status: 'pending', dispatched_at: new Date() }) }) };
    });
    await dispatchPendingExplicitOptinAsks({
      pendingExplicitOptinAsks: [{ entry }],
      svc: { id: 'svc-1', service_address_line1: '100 Sample Ln', service_address_city: 'Sarasota' },
      customerId: 'c1', callSid: 'CA1', maskSid: (s) => s, db: uncertainDb, logger: { warn: jest.fn(), error: jest.fn() }, markOptinAsk,
      recipientOptin: {
        visitAskState: async () => ({ state: 'live' }),
        claimRecipientOptins: async () => [{ key: '5550177777', customerId: 'c1', visitId: 'svc-1' }],
        dispatchRecipientOptins: async () => 0,
      },
    });
    await new Promise((r) => setImmediate(r));
    expect(marks).toEqual(['dispatching', 'sent_uncertain']);

    const optinSrc = require('fs').readFileSync(require.resolve('../services/recipient-optin'), 'utf8');
    expect(optinSrc).toContain('function scopeVisitlessReclaim(query, visitId)');
    expect(optinSrc).toContain('orWhereNot({ requested_by: EXPLICIT_OPTIN_NO_DEMOTE_SOURCE })');

    marks.length = 0;
    await markUnhandledExplicitOptinAsks([{ entry }], false, markOptinAsk);
    expect(marks).toEqual(['not_sent:no_booking']);
    marks.length = 0;
    await markUnhandledExplicitOptinAsks([{ entry }], true, markOptinAsk);
    expect(marks).toEqual([]);
  });
});
