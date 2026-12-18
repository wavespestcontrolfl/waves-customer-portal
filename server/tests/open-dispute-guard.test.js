'use strict';

jest.mock('../services/collections/collection-hold', () => ({
  messagingHeldByCollectionHold: jest.fn(),
}));

const { messagingHeldByCollectionHold } = require('../services/collections/collection-hold');
const { hasOpenCustomerDispute, openDisputeProviderPreSendCheck } = require('../services/open-dispute-guard');

function makeMockDb({ disputedPayment = null, prepaySuspended = null, partialDispute = null, throwErr = null } = {}) {
  const calls = [];
  const fn = jest.fn((table) => {
    const chain = {
      where: (...a) => { calls.push({ table, m: 'where', a }); return chain; },
      whereRaw: (...a) => { calls.push({ table, m: 'whereRaw', a }); return chain; },
      whereNotNull: (...a) => { calls.push({ table, m: 'whereNotNull', a }); return chain; },
      first: async () => {
        if (throwErr) throw throwErr;
        if (table === 'payments') return disputedPayment;
        if (table === 'annual_prepay_terms') return prepaySuspended;
        if (table === 'stripe_orphan_charges') return partialDispute;
        return null;
      },
    };
    return chain;
  });
  fn._calls = calls;
  return fn;
}

describe('open-dispute-guard (AI kill-switch)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('returns open: false when no open disputed payment, hold, prepay suspension, or partial dispute exists', async () => {
    messagingHeldByCollectionHold.mockResolvedValue({ held: false });
    const mockDb = makeMockDb();
    const res = await hasOpenCustomerDispute('cust-clean', mockDb);
    expect(res).toEqual({ open: false, reasons: [] });
    // Excludes closed lost disputes (metadata.dispute_final IS NULL), retained prepay markers (status='payment_pending' + no finalized dispute), and matches pre-settlement combined markers
    expect(mockDb._calls.some((c) => c.table === 'payments' && c.m === 'whereRaw' && String(c.a[0]).includes('dispute_final'))).toBe(true);
    expect(mockDb._calls.some((c) => c.table === 'annual_prepay_terms' && c.m === 'where' && c.a[0]?.status === 'payment_pending')).toBe(true);
    expect(mockDb._calls.some((c) => c.table === 'annual_prepay_terms' && c.m === 'whereRaw' && String(c.a[0]).includes('dispute_final'))).toBe(true);
    expect(mockDb._calls.some((c) => c.table === 'payments' && c.m === 'whereRaw' && String(c.a[0]).includes("waves_customer_id"))).toBe(true);
    expect(mockDb._calls.some((c) => c.table === 'stripe_orphan_charges' && c.m === 'whereRaw' && String(c.a[0]).includes('SPLIT_PART') && String(c.a[0]).includes('invoices'))).toBe(true);
  });

  test('raw handoff query checks collections_flags.flag, pre-settlement combined disputes, active prepay status, and fails closed on non-boolean results', async () => {
    let seenSql = '';
    const rawTrue = {
      raw: jest.fn(async (sql) => { seenSql = String(sql); return { rows: [{ open_dispute: true }] }; }),
    };
    expect(await hasOpenCustomerDispute('cust-raw', rawTrue)).toEqual({ open: true, reasons: ['open_dispute_raw'] });
    expect(seenSql).toContain("flag = 'collection_hold'");
    expect(seenSql).not.toContain('flag_type');
    expect(seenSql).toContain("apt.status = 'payment_pending'");
    expect(seenSql).toContain("waves_customer_id");
    expect(seenSql).toContain('SPLIT_PART');
    expect(seenSql).toContain('i.stripe_payment_intent_id = SPLIT_PART');

    const rawFalse = { raw: jest.fn(async () => ({ rows: [{ open_dispute: false }] })) };
    expect(await hasOpenCustomerDispute('cust-raw', rawFalse)).toEqual({ open: false, reasons: [] });

    // Non-boolean / unexpected row shape fails closed
    const rawMissingBool = { raw: jest.fn(async () => ({ rows: [{ other: 1 }] })) };
    expect(await hasOpenCustomerDispute('cust-raw', rawMissingBool)).toEqual({ open: true, reasons: ['lookup_failed'] });
  });

  test('blocks on open disputed payment, collection dispute hold, prepay suspension, or unresolved partial combined dispute', async () => {
    messagingHeldByCollectionHold.mockResolvedValue({ held: false });
    expect(await hasOpenCustomerDispute('cust-1', makeMockDb({ disputedPayment: { id: 'p-1' } }))).toEqual({
      open: true, reasons: ['disputed_payment'],
    });

    messagingHeldByCollectionHold.mockResolvedValue({ held: true, reason: 'hold' });
    expect(await hasOpenCustomerDispute('cust-2', makeMockDb())).toEqual({
      open: true, reasons: ['collection_dispute_hold'],
    });

    messagingHeldByCollectionHold.mockResolvedValue({ held: false });
    expect(await hasOpenCustomerDispute('cust-3', makeMockDb({ prepaySuspended: { id: 't-1' } }))).toEqual({
      open: true, reasons: ['annual_prepay_dispute_suspended'],
    });

    expect(await hasOpenCustomerDispute('cust-4', makeMockDb({ partialDispute: { id: 'o-1' } }))).toEqual({
      open: true, reasons: ['partial_combined_dispute'],
    });
  });

  test('providerPreSendCheck rechecks disputes on the handoff connection ({ dbi }) and fails closed on error', async () => {
    messagingHeldByCollectionHold.mockResolvedValue({ held: false });
    const check = openDisputeProviderPreSendCheck({ customerId: 'cust-1' });
    expect(await check({ dbi: makeMockDb() })).toEqual({ ok: true });
    expect(await check({ dbi: makeMockDb({ disputedPayment: { id: 'p-1' } }) })).toEqual({
      ok: false, code: 'open_dispute_hold', reason: 'open_dispute_hold',
    });
    expect(await check({ dbi: makeMockDb({ throwErr: new Error('db down') }) })).toEqual({
      ok: false, code: 'open_dispute_hold', reason: 'open_dispute_hold',
    });
  });

  test('fails closed on missing customerId or DB lookup failure', async () => {
    expect(await hasOpenCustomerDispute(null, makeMockDb())).toEqual({ open: true, reasons: ['missing_customer_id'] });
    messagingHeldByCollectionHold.mockResolvedValue({ held: false });
    expect(await hasOpenCustomerDispute('cust-err', makeMockDb({ throwErr: new Error('db timeout') }))).toEqual({
      open: true,
      reasons: ['lookup_failed'],
    });
  });
});
