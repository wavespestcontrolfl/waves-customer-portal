'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { sharedPhoneItems } = require('../services/admin-alert-contact-witnesses');
const { supersedeOlderPaymentFailedAlertsForInvoice, SUPERSEDE_RESOLUTION } = require('../services/payment-failed-alert-close');

function makeWitnessConn(tableRows) {
  const conn = (table) => {
    const q = {
      whereNull: () => q,
      whereNotNull: () => q,
      where: () => q,
      whereRaw: () => q,
      modify: (fn) => { fn(q); return q; },
      select: async () => tableRows[table] || [],
      distinct: async () => tableRows[table] || [],
    };
    return q;
  };
  conn.raw = (sql, bindings) => ({ __raw: sql, bindings });
  return conn;
}

describe('admin-alert audit 2026-12-20 guards', () => {
  const CUST_A = '11111111-1111-4111-8111-111111111111';
  const CUST_B = '22222222-2222-4222-8222-222222222222';
  const SINCE = new Date('2026-12-01T00:00:00Z');

  describe('Bug 1: sharedPhoneItems handles unknown-sender tracking_text without false-sharing single customers', () => {
    test('tracking_text (customerId: null) stays unambiguous for 0 or 1 tied customer, and stays shared for 2+ distinct customers', async () => {
      const zero = { item: { id: 'n0', kind: 'sms' }, customerId: null, peers: new Set(['9415550100']) };
      const one = { item: { id: 'n1', kind: 'sms' }, customerId: null, peers: new Set(['9415550101']) };
      const two = { item: { id: 'n2', kind: 'sms' }, customerId: null, peers: new Set(['9415550102']) };
      const conn = makeWitnessConn({
        customers: [
          { customer_id: CUST_A, peer: '9415550101' },
          { customer_id: CUST_A, peer: '9415550102' },
        ],
        'sms_log as sl': [
          { customer_id: CUST_A, peer: '9415550101' },
          { customer_id: CUST_B, peer: '9415550102' },
        ],
        'call_log as cl': [],
        'conversations as cv': [],
      });

      const shared = await sharedPhoneItems(conn, [zero, one, two], SINCE);
      expect(shared.has(zero)).toBe(false);
      expect(shared.has(one)).toBe(false);
      expect(shared.has(two)).toBe(true);
    });

    test('known customer (customerId set) stays unambiguous for itself and shared if another customer id is tied', async () => {
      const ownOnly = { item: { id: 'k1', kind: 'sms' }, customerId: CUST_A, peers: new Set(['9415550101']) };
      const sharedOther = { item: { id: 'k2', kind: 'sms' }, customerId: CUST_A, peers: new Set(['9415550102']) };
      const conn = makeWitnessConn({
        customers: [
          { customer_id: CUST_A, peer: '9415550101' },
          { customer_id: CUST_B, peer: '9415550102' },
        ],
        'sms_log as sl': [],
        'call_log as cl': [],
        'conversations as cv': [],
      });

      const shared = await sharedPhoneItems(conn, [ownOnly, sharedOther], SINCE);
      expect(shared.has(ownOnly)).toBe(false);
      expect(shared.has(sharedOther)).toBe(true);
    });
  });

  describe('Bug 4c: supersedeOlderPaymentFailedAlertsForInvoice enforces kept-row fence and skips combined allocations', () => {
    test('returns 0 without writing when kept bell is missing or already closed', async () => {
      let updated = false;
      const conn = () => {
        const q = {
          where: () => q,
          whereRaw: () => q,
          whereNull: () => q,
          orderBy: () => q,
          first: async () => null,
          update: async () => { updated = true; return 1; },
        };
        return q;
      };
      const closed = await supersedeOlderPaymentFailedAlertsForInvoice({
        invoiceId: CUST_A,
        keepDedupeKey: 'payment-failed:pi_new:ch_new',
        conn,
      });
      expect(closed).toBe(0);
      expect(updated).toBe(false);
    });

    test('orders by immutable attempt timestamp, preserves ledger-identified combined allocations, and writes doneColumns supersede', async () => {
      const keptAt = new Date('2026-12-20T05:10:00Z');
      const raws = [];
      let updatePatch = null;
      let updatedIds = null;
      const singleCand = {
        id: '00000000-0000-4000-8000-000000000001',
        created_at: new Date('2026-12-20T05:00:00Z'),
        metadata: { triggerKey: 'payment_failed', payload: { invoiceId: CUST_A, paymentIntentId: 'pi_old_single', attemptCreatedAt: '2026-12-20T04:55:00Z' } },
      };
      const newerAttemptCand = {
        id: '00000000-0000-4000-8000-000000000003',
        created_at: new Date('2026-12-20T05:05:00Z'),
        metadata: { triggerKey: 'payment_failed', payload: { invoiceId: CUST_A, paymentIntentId: 'pi_newer_attempt', attemptCreatedAt: '2026-12-20T05:04:00Z' } },
      };
      const ledgerCombinedCand = {
        id: '00000000-0000-4000-8000-000000000002',
        created_at: new Date('2026-12-20T05:00:00Z'),
        metadata: { triggerKey: 'payment_failed', payload: { invoiceId: CUST_A, paymentIntentId: 'pi_old_combined', attemptCreatedAt: '2026-12-20T04:50:00Z' } },
      };
      const ledgerByPi = {
        pi_new: [{ metadata: { invoice_id: CUST_A }, created_at: '2026-12-20T05:00:00Z' }],
        pi_old_single: [{ metadata: { invoice_id: CUST_A }, created_at: '2026-12-20T04:55:00Z' }],
        pi_newer_attempt: [{ metadata: { invoice_id: CUST_A }, created_at: '2026-12-20T05:04:00Z' }],
        pi_old_combined: [{ metadata: { invoice_id: CUST_A } }, { metadata: { invoice_id: CUST_B } }],
      };
      let notifCalls = 0;
      const conn = (table) => {
        if (table === 'payments') {
          let pi = null;
          const pq = {
            where: (obj) => { pi = obj.stripe_payment_intent_id; return pq; },
            select: async () => ledgerByPi[pi] || [],
          };
          return pq;
        }
        notifCalls += 1;
        const idx = notifCalls;
        const q = {
          where: () => q,
          whereIn: (_col, ids) => { updatedIds = ids; return q; },
          whereRaw: (sql, bindings) => { raws.push({ idx, sql: String(sql), bindings }); return q; },
          whereNull: () => q,
          orWhereRaw: () => q,
          orderBy: () => q,
          first: async () => ({
            id: '00000000-0000-4000-8000-000000000009',
            created_at: keptAt,
            metadata: { triggerKey: 'payment_failed', payload: { invoiceId: CUST_A, paymentIntentId: 'pi_new', attemptCreatedAt: '2026-12-20T05:00:00Z' } },
          }),
          select: async () => [singleCand, newerAttemptCand, ledgerCombinedCand],
          update: async (patch) => { updatePatch = patch; return updatedIds ? updatedIds.length : 0; },
        };
        return q;
      };
      conn.raw = (sql, bindings) => ({ __raw: sql, bindings });

      const closed = await supersedeOlderPaymentFailedAlertsForInvoice({
        invoiceId: CUST_A,
        keepDedupeKey: 'payment-failed:pi_new:ch_new',
        conn,
      });
      expect(closed).toBe(1);
      expect(updatedIds).toEqual([singleCand.id]);
      expect(updatePatch).toMatchObject({ done_by: 'supersede' });
      expect(JSON.stringify(updatePatch.resolution)).toContain(SUPERSEDE_RESOLUTION);
      const selectRaws = raws.filter((r) => r.idx === 2).map((r) => r.sql);
      expect(selectRaws.some((s) => s.includes("allocationInvoiceIds') IS DISTINCT FROM 'array'"))).toBe(true);
    });
  });
});
