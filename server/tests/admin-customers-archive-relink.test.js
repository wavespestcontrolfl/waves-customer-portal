/**
 * DELETE /admin/customers/:id (archive) and PATCH /:id/restore both re-run the
 * newsletter twin picker INSIDE their transaction — symmetric, so archiving a
 * primary moves links to the secondary and restoring it moves them back.
 * Archive keys on the archived customer_id (catching subscribers whose stored
 * email snapshot has drifted from the customer's current email); restore keys
 * on the restored customer's email.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockSupersede = jest.fn(async () => []);
jest.mock('../services/customer-contact-requests', () => ({ supersedeForCustomer: (...args) => mockSupersede(...args) }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'admin-1'; req.techRole = 'admin'; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));
// withCustomerDeletionGate (termite-annual-renewal-charge.js, Codex #4971
// r21) takes the customer's termite keys as transaction-level advisory locks
// through acquireTermiteGateAtEntry on the archive's own transaction; the
// query-builder stub below cannot answer termiteGateKeys' whereRaw scan, so
// the lock step is a spy here (its real behavior is proven on Postgres in
// annual-prepay-invoice-routes-postgres.test.js).
jest.mock('../services/annual-prepay-renewals', () => ({
  ...jest.requireActual('../services/annual-prepay-renewals'),
  acquireTermiteGateAtEntry: jest.fn(async () => []),
}));
jest.mock('../services/newsletter-subscribers', () => ({
  relinkSubscribersForEmail: jest.fn(async () => ({ winnerId: 'winner-1', relinked: 1 })),
  relinkSubscribersFromArchivedCustomer: jest.fn(async () => ({ relinked: 2 })),
}));

const mockState = { customer: null, updates: [], locks: [] };
let mockTrx;
jest.mock('../models/db', () => {
  const builder = (table, viaTrx) => {
    const q = { _where: {} };
    q.where = (c) => { Object.assign(q._where, c); return q; };
    q.whereNull = () => q;
    q.whereNotNull = () => q;
    // ADMIN-BUG-R14 guard (customer-lifecycle-guard.js): the DELETE route
    // now pre-checks for a live future visit / active prepay term before
    // archiving. This fixture's customer has neither, so every non-customers
    // table read must keep resolving null/no-row through these no-op chains.
    q.whereNot = () => q;
    q.whereNotIn = () => q;
    q.whereIn = (column, values) => { q._in = [column, values]; return q; };
    q.orderBy = (column) => { q._orderBy = column; return q; };
    q.whereRaw = () => q;
    q.leftJoin = () => q;
    // findPendingPrepayInvoice (admin-cancellation.js, reused by
    // churnGuardForRow — round-3 structural fix) selects candidate pending
    // terms; this fixture has none, so a no-op chain resolving to an
    // object with no .length (→ !pending.length → true → null) is correct.
    q.select = () => q;
    // The archive/restore/stage transactions take the customers row lock
    // before the guard (pre-push audit on 1e776e385e).
    q.forUpdate = () => { mockState.locks.push({ table, viaTrx, where: { ...q._where }, whereIn: q._in || null, orderBy: q._orderBy || null }); return q; };
    q.first = async () => (table === 'customers' ? mockState.customer : null);
    q.update = async (patch) => { mockState.updates.push({ table, viaTrx, where: { ...q._where }, patch }); return 1; };
    return q;
  };
  const db = (table) => builder(table, false);
  db.transaction = jest.fn(async (fn) => {
    mockTrx = Object.assign((table) => builder(table, true), { fn: { now: () => 'NOW()' }, raw: jest.fn(async () => undefined), isTrx: true });
    return fn(mockTrx);
  });
  return db;
});

const express = require('express');
const db = require('../models/db');
const { recordAuditEvent } = require('../services/audit-log');
const { relinkSubscribersForEmail, relinkSubscribersFromArchivedCustomer } = require('../services/newsletter-subscribers');
const router = require('../routes/admin-customers');

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/admin/customers', router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((r) => server.close(r)); }
}

beforeEach(() => { jest.clearAllMocks(); mockState.updates = []; mockState.locks = []; });

describe('DELETE /admin/customers/:id (archive)', () => {
  beforeEach(() => { mockState.customer = { id: 'cust-1', email: 'Household@Example.com', deleted_at: null }; });

  test('sets deleted_at, relinks BY THE ARCHIVED ID (not the email) on the trx, audits on the same trx', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/customers/cust-1`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ success: true });
    });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    // A second-contact request still waiting on this customer closes with the archive.
    expect(mockSupersede).toHaveBeenCalledWith(mockTrx, 'cust-1', 'archived');
    // ADMIN-BUG-R14 (round 3): churnGuardForRow runs INSIDE this
    // transaction, under the row lock, and writes the canonical billing
    // disarm (customers active/autopay_enabled/next_charge_date,
    // payment_methods.autopay_enabled, payments.next_retry_at) on the trx
    // BEFORE deleted_at is stamped — every write is transactional.
    expect(mockState.updates).toEqual([
      // r6: archive never touches `active` (deleted_at already removes the
      // row from every charge set; restore must hand it back as archived).
      expect.objectContaining({ table: 'customers', viaTrx: true, where: { id: 'cust-1' }, patch: expect.objectContaining({ autopay_enabled: false, next_charge_date: null }) }),
      expect.objectContaining({ table: 'customer_refresh_tokens', viaTrx: true, where: { customer_id: 'cust-1' }, patch: expect.objectContaining({ revoke_reason: 'account_inactive', revoked_at: expect.any(Date) }) }),
      expect.objectContaining({ table: 'payment_methods', viaTrx: true, patch: { autopay_enabled: false } }),
      expect.objectContaining({ table: 'payments', viaTrx: true, patch: { next_retry_at: null } }),
      expect.objectContaining({ table: 'customers', viaTrx: true, where: { id: 'cust-1' }, patch: { deleted_at: expect.any(Date) } }),
      expect.objectContaining({ table: 'customer_moves', viaTrx: true, where: { customer_id: 'cust-1' }, patch: expect.objectContaining({ status: 'closed', closed_reason: 'cancelled' }) }),
    ]);
    // r6: no write on this path touches `active`.
    expect(mockState.updates.filter((u) => u.table === 'customers').every((u) => !('active' in u.patch))).toBe(true);
    // By id: a subscriber whose stored email drifted from customer.email is
    // still found (it carries the archived customer_id) and moves to the twin
    // of its own email — the email-keyed helper would have missed it.
    expect(relinkSubscribersFromArchivedCustomer).toHaveBeenCalledTimes(1);
    expect(relinkSubscribersFromArchivedCustomer.mock.calls[0][0]).toBe(mockTrx);
    expect(relinkSubscribersFromArchivedCustomer.mock.calls[0][1]).toBe('cust-1');
    expect(relinkSubscribersForEmail).not.toHaveBeenCalled();
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'customer.archive', resource_id: 'cust-1', critical: true, trx: mockTrx,
      metadata: expect.objectContaining({ newsletterRelinked: 2 }),
    }));
  });

  test('relink failure rolls the archive back (no audit, 500)', async () => {
    relinkSubscribersFromArchivedCustomer.mockRejectedValueOnce(new Error('relink exploded'));
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/customers/cust-1`, { method: 'DELETE' });
      expect(res.status).toBe(500);
    });
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });
});

// The Intelligence Bar's delete_duplicate_customer runs the SAME handler
// without an HTTP request (owner ruling 2026-10-07): same writes, same
// relink, same audit row, the operator as the actor.
describe('archiveCustomerAsAdmin (the DELETE /:id handler, no HTTP)', () => {
  beforeEach(() => { mockState.customer = { id: 'cust-1', email: 'Household@Example.com', deleted_at: null }; });

  test('resolves the reply the route sends and makes the same writes + audit as DELETE /:id', async () => {
    await expect(router.archiveCustomerAsAdmin({ customerId: 'cust-1', actor: { technicianId: 'admin-9', userAgent: 'intelligence-bar:delete_duplicate_customer' } }))
      .resolves.toEqual({ status: 200, json: { success: true } });
    expect(mockState.updates).toEqual([
      expect.objectContaining({ table: 'customers', viaTrx: true, where: { id: 'cust-1' }, patch: expect.objectContaining({ autopay_enabled: false, next_charge_date: null }) }),
      expect.objectContaining({ table: 'customer_refresh_tokens', viaTrx: true, where: { customer_id: 'cust-1' }, patch: expect.objectContaining({ revoke_reason: 'account_inactive', revoked_at: expect.any(Date) }) }),
      expect.objectContaining({ table: 'payment_methods', viaTrx: true, patch: { autopay_enabled: false } }),
      expect.objectContaining({ table: 'payments', viaTrx: true, patch: { next_retry_at: null } }),
      expect.objectContaining({ table: 'customers', viaTrx: true, where: { id: 'cust-1' }, patch: { deleted_at: expect.any(Date) } }),
      expect.objectContaining({ table: 'customer_moves', viaTrx: true, where: { customer_id: 'cust-1' }, patch: expect.objectContaining({ status: 'closed', closed_reason: 'cancelled' }) }),
    ]);
    expect(relinkSubscribersFromArchivedCustomer).toHaveBeenCalledWith(mockTrx, 'cust-1');
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'customer.archive', resource_id: 'cust-1', actor_id: 'admin-9', critical: true, trx: mockTrx,
      user_agent: 'intelligence-bar:delete_duplicate_customer',
    }));
  });

  test('a missing or already-deleted customer resolves the route\'s 404, writing nothing', async () => {
    mockState.customer = null;
    await expect(router.archiveCustomerAsAdmin({ customerId: 'cust-1', actor: { technicianId: 'admin-9' } }))
      .resolves.toEqual({ status: 404, json: { error: 'Customer not found' } });
    expect(mockState.updates).toEqual([]);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test('precheck runs inside the archive transaction after the row lock; a throw rolls back before any write', async () => {
    const precheck = jest.fn(async (trx) => {
      expect(trx).toBe(mockTrx);
      throw Object.assign(new Error('no longer empty'), { previewChanged: true });
    });
    await expect(router.archiveCustomerAsAdmin({ customerId: 'cust-1', actor: { technicianId: 'admin-9' }, precheck }))
      .rejects.toMatchObject({ message: 'no longer empty', previewChanged: true });
    expect(precheck).toHaveBeenCalledTimes(1);
    expect(mockState.updates).toEqual([]);
    expect(relinkSubscribersFromArchivedCustomer).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test('alsoLock: BOTH customer rows are locked FOR UPDATE in one ascending-id statement before the precheck, and held through the archive', async () => {
    // Either id order: the statement is one whereIn + orderBy(id), so the
    // database takes the rows in ascending id, never "archived row first".
    for (const [stubId, keeperId] of [['cust-1', 'cust-0'], ['cust-1', 'cust-2']]) {
      mockState.locks = [];
      let locksSeenByPrecheck = null;
      const precheck = jest.fn(async () => { locksSeenByPrecheck = [...mockState.locks]; });
      await expect(router.archiveCustomerAsAdmin({ customerId: stubId, actor: { technicianId: 'admin-9' }, precheck, alsoLock: keeperId }))
        .resolves.toEqual({ status: 200, json: { success: true } });
      const customerLocks = mockState.locks.filter((l) => l.table === 'customers' && l.viaTrx);
      expect(customerLocks).toHaveLength(1);
      expect(customerLocks[0]).toMatchObject({ whereIn: ['id', [stubId, keeperId]], orderBy: 'id' });
      // Locked before the precheck ran (so before every check and write), inside the archive transaction.
      expect(locksSeenByPrecheck.filter((l) => l.table === 'customers' && l.viaTrx)).toHaveLength(1);
      // The archive write follows on the same transaction; no second lock statement releases or reorders it.
      expect(mockState.updates.filter((u) => u.table === 'customers').at(-1)).toEqual(expect.objectContaining({ table: 'customers', viaTrx: true, patch: { deleted_at: expect.any(Date) } }));
      expect(mockState.updates.at(-1)).toEqual(expect.objectContaining({ table: 'customer_moves', viaTrx: true, where: { customer_id: 'cust-1' }, patch: expect.objectContaining({ status: 'closed', closed_reason: 'cancelled' }) }));
    }
  });

  test('without alsoLock (the customer page) the single-row lock is unchanged', async () => {
    await router.archiveCustomerAsAdmin({ customerId: 'cust-1', actor: {} });
    const customerLocks = mockState.locks.filter((l) => l.table === 'customers' && l.viaTrx);
    expect(customerLocks).toEqual([{ table: 'customers', viaTrx: true, where: { id: 'cust-1' }, whereIn: null, orderBy: null }]);
  });

  test('a passing precheck lets the same archive run', async () => {
    const precheck = jest.fn(async () => {});
    await expect(router.archiveCustomerAsAdmin({ customerId: 'cust-1', actor: { technicianId: 'admin-9' }, precheck }))
      .resolves.toEqual({ status: 200, json: { success: true } });
    expect(precheck).toHaveBeenCalledWith(mockTrx);
    expect(mockState.updates.filter((u) => u.table === 'customers').at(-1)).toEqual(expect.objectContaining({ table: 'customers', patch: { deleted_at: expect.any(Date) } }));
    expect(mockState.updates.at(-1)).toEqual(expect.objectContaining({ table: 'customer_moves', patch: expect.objectContaining({ status: 'closed', closed_reason: 'cancelled' }) }));
  });

  test('an error the handler passes to next() rejects', async () => {
    relinkSubscribersFromArchivedCustomer.mockRejectedValueOnce(new Error('relink exploded'));
    await expect(router.archiveCustomerAsAdmin({ customerId: 'cust-1', actor: {} })).rejects.toThrow('relink exploded');
  });
});

describe('PATCH /admin/customers/:id/restore', () => {
  beforeEach(() => { mockState.customer = { id: 'cust-1', email: 'Household@Example.com', deleted_at: new Date('2026-08-01') }; });

  test('clears deleted_at, re-runs the email-keyed relink on the trx, audits on the same trx', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/customers/cust-1/restore`, { method: 'PATCH' });
      expect(res.status).toBe(200);
      // Restore never re-arms billing, and the response says so.
      await expect(res.json()).resolves.toEqual({
        success: true,
        billing_rearmed: false,
        message: expect.stringMatching(/Auto Pay and automatic charges stay off/),
      });
    });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(mockState.updates).toEqual([
      // ADMIN-BUG-R14 (round 3 → r6): restore disarms billing FIRST
      // (preserving `active` — a legacy row archived before the archive-
      // time disarm existed may still be billing-armed), then clears ONLY
      // deleted_at: the customer comes back exactly as archived.
      expect.objectContaining({ table: 'customers', viaTrx: true, where: { id: 'cust-1' }, patch: expect.objectContaining({ autopay_enabled: false, next_charge_date: null }) }),
      expect.objectContaining({ table: 'customer_refresh_tokens', viaTrx: true, where: { customer_id: 'cust-1' }, patch: expect.objectContaining({ revoke_reason: 'account_inactive', revoked_at: expect.any(Date) }) }),
      expect.objectContaining({ table: 'payment_methods', viaTrx: true, patch: { autopay_enabled: false } }),
      expect.objectContaining({ table: 'payments', viaTrx: true, patch: { next_retry_at: null } }),
      expect.objectContaining({ table: 'customers', viaTrx: true, where: { id: 'cust-1' }, patch: { deleted_at: null } }),
    ]);
    expect(mockState.updates.filter((u) => u.table === 'customers').every((u) => !('active' in u.patch))).toBe(true);
    expect(relinkSubscribersForEmail).toHaveBeenCalledWith(mockTrx, 'Household@Example.com');
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'customer.restore', resource_id: 'cust-1', critical: true, trx: mockTrx,
      metadata: expect.objectContaining({ newsletterRelinkedTo: 'winner-1', newsletterRelinked: 1 }),
    }));
  });
});
