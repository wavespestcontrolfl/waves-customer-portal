/**
 * /admin/invoices/payment-notices — the park queue for Zelle notices the
 * reconciler could not settle. Pins:
 *   - the static paths win over /:id (Express order) and are admin-only
 *     (listed in NAMED_INVOICE_GETS, so the single-invoice staff exemption
 *     never applies);
 *   - apply re-validates the invoice LIVE (exact cents, open self-pay, payer
 *     re-resolved — the stored candidate list never authorizes), claims the
 *     notice (parked → processing) BEFORE settling, settles through
 *     recordManualPayment with the Zelle tender + receipt email/SMS, then
 *     closes it (processing → applied); a settlement failure hands it back
 *     to the queue as apply_failed;
 *   - refusals from the settlement path keep their status codes;
 *   - ignore is a CAS: parked → ignored, 409 otherwise, 404 when missing;
 *   - a bank-feed notice (GATE_ZELLE_BANK_RECONCILE) has no email to stamp
 *     and settles only while the bank still lists its credit as it was read
 *     (same cents, still a credit, no withdrawal or pending correction),
 *     checked before the claim and again, under a bank-row lock, in the
 *     settlement fence;
 *   - resolving a notice (apply or ignore) closes its review alert.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((sql) => sql);
  fn.fn = { now: jest.fn(() => 'NOW()') };
  // Claim + settle + close run under a row lock; the trx reuses the per-table
  // recorder (forUpdate reads come from `locks`).
  fn.transaction = jest.fn(async (work) => { const trx = (table) => fn(table); trx.fn = fn.fn; return work(trx); });
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'admin-1'; req.techRole = 'admin'; req.technician = { name: 'Adam' }; return next(); },
  requireAdmin: jest.fn((_req, _res, next) => next()),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/invoice-manual-payment', () => ({
  VALID_PAYMENT_METHODS: ['cash', 'check', 'zelle', 'venmo', 'paypal', 'other'],
  recordManualPayment: jest.fn(async (id) => ({ invoice: { id, invoice_number: 'WPC-2026-0500', customer_id: 'cust-1', status: 'paid' }, receipt: { email: { ok: true }, sms: { ok: true } } })),
  retireOpenPaymentIntentBeforeSettlement: jest.fn(async () => null),
}));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => undefined) }));
jest.mock('../services/open-balance', () => ({
  openSelfPayInvoicesByAmountDue: jest.fn(async () => []),
  openSelfPayInvoicesByIds: jest.fn(async () => []),
  openBalanceSummary: jest.fn(async () => ({ total: 0, count: 0, complete: true })),
  rowIsSelfPayDue: jest.fn(async () => true),
  MAX_AMOUNT_CANDIDATES: 25,
}));
jest.mock('../services/zelle-parked-review', () => ({
  enrichParkedNotices: jest.fn(async (rows) => rows),
}));
jest.mock('../services/admin-alert-episodes', () => ({ closeAdminAlertKeys: jest.fn(async () => 1) }));

const express = require('express');
const db = require('../models/db');
const { requireAdmin } = require('../middleware/admin-auth');
const { recordManualPayment } = require('../services/invoice-manual-payment');
const NotificationService = require('../services/notification-service');
const OpenBalance = require('../services/open-balance');
const ZelleParkedReview = require('../services/zelle-parked-review');
const { closeAdminAlertKeys } = require('../services/admin-alert-episodes');
const router = require('../routes/admin-invoices');
// The apply handler lazy-requires the reconciler on its first call. Loading its
// module graph cold (~1 s idle, several under a parallel run) inside the first
// apply test blew the 5 s test timeout in CI — load it here, outside any test.
require('../services/zelle-notice-reconciler');

let tables;
function builder(table) {
  const t = tables[table] || (tables[table] = { firsts: [], selects: [], updates: [], calls: [] });
  const b = {};
  ['where', 'whereIn', 'whereRaw', 'orderBy', 'limit'].forEach((m) => { b[m] = jest.fn((...a) => { t.calls.push([m, ...a]); return b; }); });
  b.forUpdate = jest.fn(() => { t.calls.push(['forUpdate']); b.locked = true; return b; });
  b.first = jest.fn(async () => {
    if (b.locked) return t.locks && t.locks.length ? t.locks.shift() : { id: 'notice-1', status: 'processing' };
    const v = t.firsts.length ? t.firsts.shift() : null;
    return typeof v === 'function' ? v(t) : v;
  });
  b.select = jest.fn(async () => (t.selects.length ? t.selects.shift() : []));
  b.update = jest.fn(async (patch) => { t.calls.push(['update', patch]); return t.updates.length ? t.updates.shift() : 1; });
  return b;
}
async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/admin/invoices', router);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/admin/invoices`;
  const call = (method, p, body) => fetch(`${base}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  try { await fn(call); } finally { await new Promise((r) => server.close(r)); }
}
const parked = (over = {}) => ({
  id: 'notice-1', email_id: 'email-1', status: 'parked', park_reason: 'name_mismatch', payer_name: 'Pat Doe', amount_cents: 11700,
  memo: 'Quarterly Service Pat D', candidates: [{ invoice_id: 'inv-1', invoice_number: 'WPC-2026-0500', exact_amount: true, name_match: false }], ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  tables = {};
  db.mockImplementation((table) => {
    if (['inbound_payment_notices', 'emails', 'invoices', 'bank_transactions'].includes(table)) return builder(table);
    throw new Error(`unexpected table ${table}`);
  });
});

describe('GET /payment-notices', () => {
  test('is served by the static route (not swallowed by /:id), admin-only, parked by default', async () => {
    tables.inbound_payment_notices = { firsts: [], selects: [[parked()]], updates: [], calls: [] };
    await withServer(async (call) => {
      const r = await call('GET', '/payment-notices');
      expect(r.status).toBe(200);
      expect(r.body.notices).toEqual([expect.objectContaining({ id: 'notice-1', status: 'parked' })]);
    });
    expect(requireAdmin).toHaveBeenCalled();
    expect(tables.inbound_payment_notices.calls).toContainEqual(['where', { status: 'parked' }]);
  });

  // Legacy rows from the removed email path; prod had 0 on 2026-11-26.
  test('an email notice carries its source email subject; a bank notice carries none', async () => {
    tables.inbound_payment_notices = { firsts: [], selects: [[parked({ email_id: 'email-1' }), parked({ id: 'notice-2', email_id: null, source: 'plaid_zelle' })]], updates: [], calls: [] };
    tables.emails = { firsts: [], selects: [[{ id: 'email-1', subject: 'Someone sent you money with Zelle' }]], updates: [], calls: [] };
    await withServer(async (call) => {
      const r = await call('GET', '/payment-notices');
      expect(r.body.notices[0]).toMatchObject({ id: 'notice-1', email_subject: 'Someone sent you money with Zelle' });
      expect(r.body.notices[1]).not.toHaveProperty('email_subject');
    });
    expect(tables.emails.calls).toContainEqual(['whereIn', 'id', ['email-1']]);
  });

  test('?status=all lifts the parked filter', async () => {
    tables.inbound_payment_notices = { firsts: [], selects: [[]], updates: [], calls: [] };
    await withServer(async (call) => { expect((await call('GET', '/payment-notices?status=all')).status).toBe(200); });
    expect(tables.inbound_payment_notices.calls.some(([m, a]) => m === 'where' && a && a.status)).toBe(false);
  });

  test('returns live-filtered candidates and recent_paid_zelle hints from enrichParkedNotices, and fails closed if enrichment throws', async () => {
    const raw = parked({ id: 'notice-enriched' });
    tables.inbound_payment_notices = { firsts: [], selects: [[raw]], updates: [], calls: [] };
    ZelleParkedReview.enrichParkedNotices.mockResolvedValueOnce([
      { ...raw, candidates: [], stale_candidates_filtered: 1, recent_paid_zelle: { customer_name: 'Pat Doe', total_paid_cents: 11700, overage_cents: 0 } },
    ]);
    await withServer(async (call) => {
      const r = await call('GET', '/payment-notices');
      expect(r.status).toBe(200);
      expect(r.body.notices[0]).toMatchObject({
        id: 'notice-enriched',
        candidates: [],
        stale_candidates_filtered: 1,
        recent_paid_zelle: { customer_name: 'Pat Doe', total_paid_cents: 11700, overage_cents: 0 },
      });
    });

    tables.inbound_payment_notices = { firsts: [], selects: [[raw]], updates: [], calls: [] };
    ZelleParkedReview.enrichParkedNotices.mockRejectedValueOnce(new Error('candidate live filter failed'));
    await withServer(async (call) => {
      const r = await call('GET', '/payment-notices');
      expect(r.status).toBe(500);
    });
  });
});

describe('POST /payment-notices/:id/apply', () => {
  const liveExact = () => OpenBalance.openSelfPayInvoicesByAmountDue.mockResolvedValueOnce([{ id: 'inv-1', invoice_number: 'WPC-2026-0500', customer_id: 'cust-1', total: '117.00', credit_applied: 0 }]);

  test('a live exact-cent invoice: claim COMMITTED with the invoice + recorder, settle via recordManualPayment (Zelle, receipt email + SMS) with no held transaction, close with a CAS on processing', async () => {
    tables.inbound_payment_notices = { firsts: [parked()], selects: [], updates: [], calls: [] };
    liveExact();
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, invoice: expect.objectContaining({ id: 'inv-1' }), receipt: { email: { ok: true }, sms: { ok: true } } });
    });
    expect(OpenBalance.openSelfPayInvoicesByAmountDue).toHaveBeenCalledWith(11700);
    expect(OpenBalance.rowIsSelfPayDue).toHaveBeenCalledWith('cust-1', expect.objectContaining({ id: 'inv-1' }));
    expect(db.transaction).not.toHaveBeenCalled(); // pool floor is 2: never hold a trx across recordManualPayment
    const calls = tables.inbound_payment_notices.calls;
    const updates = calls.filter(([m]) => m === 'update').map(([, p]) => p);
    expect(calls[calls.findIndex(([m]) => m === 'update') - 1]).toEqual(['where', { id: 'notice-1', status: 'parked' }]);
    const closeAt = calls.findIndex(([m, p]) => m === 'update' && p.status === 'applied');
    expect(updates[0]).toMatchObject({ status: 'processing', match_method: 'manual', matched_invoice_id: 'inv-1', matched_customer_id: 'cust-1', applied_by: 'Adam', claim_token: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    // Every later write on the notice is fenced by that token.
    expect(calls[closeAt - 1]).toEqual(['where', { id: 'notice-1', status: 'processing', claim_token: updates[0].claim_token }]);
    expect(updates[1]).toMatchObject({ status: 'applied', match_method: 'manual', matched_invoice_id: 'inv-1', matched_customer_id: 'cust-1', applied_by: 'Adam' });
    // The operator who tapped Apply rides along as recordedByTechnicianId:
    // the invoice-issued closeout (GATE_INVOICE_ISSUED_CLOSES_VISIT) writes
    // them up as the actor of the visit transition, never the system.
    expect(recordManualPayment).toHaveBeenCalledWith('inv-1', {
      method: 'zelle', reference: 'Pat Doe', note: 'Zelle memo: Quarterly Service Pat D', recordedBy: 'Adam', recordedByTechnicianId: 'admin-1', sendReceipt: true, via: 'both', expectedAmountCents: 11700, requireSelfPay: true, settlementFence: expect.any(Function),
    });
    const fenceTrx = jest.fn(() => ({ where: jest.fn((w) => { fenceTrx.where = w; return { forUpdate: jest.fn(() => ({ first: jest.fn(async () => null) })) }; }) }));
    expect(await recordManualPayment.mock.calls[0][1].settlementFence(fenceTrx)).toBe(false);
    expect(fenceTrx.where).toEqual({ id: 'notice-1', status: 'processing', claim_token: updates[0].claim_token });
    expect(tables.emails.calls.find(([m]) => m === 'update')[1]).toMatchObject({ auto_action: 'zelle_notice_applied:WPC-2026-0500' });
    expect(closeAdminAlertKeys).toHaveBeenCalledWith(db, ['zelle-notice:notice-1'], 'zelle notice applied', { resolution: 'Recorded on WPC-2026-0500' });
  });

  test('validates a selected exact-cent invoice directly when more than 25 open invoices share the amount', async () => {
    tables.inbound_payment_notices = { firsts: [parked()], selects: [], updates: [], calls: [] };
    const fullPage = Array.from({ length: 25 }, (_, i) => ({
      id: `inv-other-${i}`, invoice_number: `WPC-2026-01${String(i).padStart(2, '0')}`, customer_id: `cust-${i}`, total: '117.00', credit_applied: 0,
    }));
    OpenBalance.openSelfPayInvoicesByAmountDue
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce([{ id: 'inv-26', invoice_number: 'WPC-2026-0526', customer_id: 'cust-26', total: '117.00', credit_applied: 0 }]);
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-26' });
      expect(r.status).toBe(200);
    });
    expect(OpenBalance.openSelfPayInvoicesByAmountDue).toHaveBeenNthCalledWith(2, 11700, { invoiceId: 'inv-26' });
    expect(recordManualPayment).toHaveBeenCalledWith('inv-26', expect.objectContaining({ expectedAmountCents: 11700 }));
  });

  // received_at = the posting day's ET midnight, as the reconciler claims it.
  const bankParked = (over = {}) => parked({ email_id: null, plaid_transaction_id: 'ptx-1', source: 'plaid_zelle', memo: null, received_at: new Date('2026-10-24T04:00:00Z'), ...over });
  const STILL_LISTED = { txn_date: '2026-10-24', amount: '117.00', direction: 'credit', status: 'unmatched', description: 'Zelle', original_description: 'Zelle money received from PAT DOE', suggestion: null };

  test('a bank-feed notice settles the same way, stamps no email and closes its review alert', async () => {
    tables.inbound_payment_notices = { firsts: [bankParked()], selects: [], updates: [], calls: [] };
    tables.bank_transactions = { firsts: [STILL_LISTED], selects: [], updates: [], calls: [] };
    liveExact();
    await withServer(async (call) => { expect((await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' })).status).toBe(200); });
    expect(tables.bank_transactions.calls).toContainEqual(['where', { plaid_transaction_id: 'ptx-1' }]);
    expect(recordManualPayment).toHaveBeenCalledWith('inv-1', expect.objectContaining({ method: 'zelle', reference: 'Pat Doe', note: '', sendReceipt: true, via: 'both', expectedAmountCents: 11700 }));
    expect(tables.emails).toBeUndefined();
    expect(closeAdminAlertKeys).toHaveBeenCalledWith(db, ['zelle-notice:notice-1'], 'zelle notice applied', { resolution: 'Recorded on WPC-2026-0500' });

    // The fence: claim FOR UPDATE, then the bank row FOR SHARE under the invoice lock.
    const { settlementFence } = recordManualPayment.mock.calls[0][1];
    // A fake payment connection: the claim reads back, the bank row is `bankRow`.
    const fenceWith = async (bankRow) => {
      const seen = [];
      const conn = (table) => {
        const q = { table, locks: [] };
        seen.push(q);
        const b = {
          where: () => b,
          forUpdate: () => { q.locks.push('update'); return b; },
          forShare: () => { q.locks.push('share'); return b; },
          first: async () => (table === 'inbound_payment_notices' ? { id: 'notice-1' } : bankRow),
        };
        return b;
      };
      conn.raw = (sql) => sql;
      return { held: await settlementFence(conn, { id: 'inv-1' }), seen: seen.map(({ table, locks }) => [table, locks]) };
    };
    expect(await fenceWith(STILL_LISTED)).toEqual({ held: true, seen: [['inbound_payment_notices', ['update']], ['bank_transactions', ['share']]] });
    expect((await fenceWith({ ...STILL_LISTED, amount: '17.00' })).held).toBe(false);
  });

  test.each([
    ['gone (plaid-sync deleted the open row)', null],
    ['flagged withdrawn on a reviewed row', { ...STILL_LISTED, suggestion: { plaidRemoved: true } }],
    ['a correction waiting on the operator', { ...STILL_LISTED, suggestion: { plaidModified: { amount: 17 } } }],
    ['corrected to another amount under the same Plaid id', { ...STILL_LISTED, amount: '17.00' }],
    ['now a debit', { ...STILL_LISTED, direction: 'debit' }],
    ['naming another payer', { ...STILL_LISTED, original_description: 'Zelle money received from SAM ROE' }],
    ['a withdrawal the operator dismissed (old values kept)', { ...STILL_LISTED, suggestion: { plaidDismissed: { removed: true } } }],
    ['ignored as personal in Bank Import', { ...STILL_LISTED, status: 'ignored' }],
    ['moved to another posting day', { ...STILL_LISTED, txn_date: '2026-10-23' }],
  ])('a bank-feed notice the bank no longer lists as read is refused before any claim: %s', async (_label, bankRow) => {
    tables.inbound_payment_notices = { firsts: [bankParked()], selects: [], updates: [], calls: [] };
    tables.bank_transactions = { firsts: [bankRow], selects: [], updates: [], calls: [] };
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' });
      expect(r.status).toBe(409);
      expect(r.body.error).toMatch(/bank changed or withdrew this transaction/);
    });
    expect(recordManualPayment).not.toHaveBeenCalled();
    expect(OpenBalance.openSelfPayInvoicesByAmountDue).not.toHaveBeenCalled();
    expect(tables.inbound_payment_notices.calls.some(([m]) => m === 'update')).toBe(false);
  });

  test('a stored candidate is NOT enough — the live exact-cent check decides (a ±$5 lead or a since-paid invoice is refused before any claim)', async () => {
    tables.inbound_payment_notices = { firsts: [parked()], selects: [], updates: [], calls: [] };
    OpenBalance.openSelfPayInvoicesByAmountDue.mockResolvedValueOnce([]); // inv-1 no longer open at 11700
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/exactly this amount due/);
    });
    expect(recordManualPayment).not.toHaveBeenCalled();
    expect(tables.inbound_payment_notices.calls.some(([m]) => m === 'update')).toBe(false);
  });

  test('a payer re-resolution drop refuses too', async () => {
    tables.inbound_payment_notices = { firsts: [parked()], selects: [], updates: [], calls: [] };
    liveExact();
    OpenBalance.rowIsSelfPayDue.mockResolvedValueOnce(false);
    await withServer(async (call) => { expect((await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' })).status).toBe(400); });
    expect(recordManualPayment).not.toHaveBeenCalled();
  });

  test('a row no longer parked at claim time (a concurrent Apply or Ignore won) → 409, nothing settled', async () => {
    tables.inbound_payment_notices = { firsts: [parked(), { status: 'ignored' }], selects: [], updates: [0], calls: [] };
    liveExact();
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' });
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ error: 'Payment notice is ignored, not parked', status: 'ignored' });
    });
    expect(recordManualPayment).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('the DB refusing the claim (another notice already holds this invoice — partial UNIQUE index) → 409, nothing settled', async () => {
    tables.inbound_payment_notices = { firsts: [parked()], selects: [], updates: [], calls: [] };
    liveExact();
    const orig = db.getMockImplementation();
    db.mockImplementation((table) => {
      const b = orig(table);
      if (table === 'inbound_payment_notices') b.update = jest.fn(async () => { throw Object.assign(new Error('duplicate key'), { code: '23505' }); });
      return b;
    });
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' });
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ error: 'Another payment notice is already settling this invoice' });
    });
    expect(recordManualPayment).not.toHaveBeenCalled();
  });

  test('a Zelle-paid invoice for this customer at these cents inside the window (no notice row) refuses Apply — unless the notice was parked as possible_duplicate (the operator overriding)', async () => {
    tables.inbound_payment_notices = { firsts: [parked()], selects: [], updates: [], calls: [] };
    tables.invoices = { firsts: [{ id: 'inv-0' }], selects: [], updates: [], calls: [] };
    liveExact();
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' });
      expect(r.status).toBe(409);
      expect(r.body.error).toMatch(/already recorded for this customer within 14 days/);
    });
    expect(recordManualPayment).not.toHaveBeenCalled();
    expect(tables.inbound_payment_notices.calls.some(([m]) => m === 'update')).toBe(false);
    // possible_duplicate park: the operator IS the override — no ledger read at all.
    tables.inbound_payment_notices = { firsts: [parked({ park_reason: 'possible_duplicate' })], selects: [], updates: [], calls: [] };
    tables.invoices = { firsts: [{ id: 'inv-0' }], selects: [], updates: [], calls: [] };
    liveExact();
    await withServer(async (call) => { expect((await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' })).status).toBe(200); });
    expect(tables.invoices.calls).toHaveLength(0);
  });

  test('a lost close with a DIFFERENT token (the notice was reclaimed) never consumes the new claim — surfaced for review, 200 (the ledger committed)', async () => {
    tables.inbound_payment_notices = { firsts: [parked(), { claim_token: 'tok-someone-else', status: 'processing' }], selects: [], updates: [1, 0], calls: [] };
    liveExact();
    await withServer(async (call) => { expect((await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' })).status).toBe(200); });
    const updates = tables.inbound_payment_notices.calls.filter(([m]) => m === 'update').map(([, p]) => p);
    expect(updates).toHaveLength(2); // claim + the failed CAS close; no forced write
    expect(NotificationService.notifyAdmin).toHaveBeenCalledWith('payment', 'Zelle payment needs review', expect.stringContaining('reclaimed'), expect.objectContaining({ dedupeKey: 'zelle-notice:notice-1:late' }));
  });

  test('a close that finds the claim already swept (settlement slower than the window, OUR token still on the row) forces applied to match the ledger', async () => {
    tables.inbound_payment_notices = { firsts: [parked(), (t) => ({ claim_token: t.calls.find(([m, p]) => m === 'update' && p.claim_token)[1].claim_token, status: 'parked' })], selects: [], updates: [1, 0], calls: [] }; // claim ok, CAS close lost
    liveExact();
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' });
      expect(r.status).toBe(200);
    });
    const updates = tables.inbound_payment_notices.calls.filter(([m]) => m === 'update').map(([, p]) => p);
    expect(updates).toHaveLength(3);
    expect(updates[2]).toMatchObject({ status: 'applied', match_method: 'manual', matched_invoice_id: 'inv-1' });
  });

  test('a settlement refusal keeps its status code and hands the notice back to the queue as apply_failed', async () => {
    tables.inbound_payment_notices = { firsts: [parked()], selects: [], updates: [], calls: [] };
    liveExact();
    recordManualPayment.mockRejectedValueOnce(Object.assign(new Error('Invoice status changed before payment could be recorded'), { statusCode: 409, currentStatus: 'paid' }));
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' });
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ error: 'Invoice status changed before payment could be recorded', current_status: 'paid' });
    });
    const updates = tables.inbound_payment_notices.calls.filter(([m]) => m === 'update').map(([, p]) => p);
    expect(updates[0]).toMatchObject({ status: 'processing' });
    expect(updates[1]).toMatchObject({ status: 'parked', park_reason: 'apply_failed', apply_error: 'Invoice status changed before payment could be recorded', matched_invoice_id: null, applied_by: null });
  });
});

describe('POST /payment-notices/:id/apply — post-commit failure', () => {
  test('a non-refusal error after the ledger committed closes the notice as applied (receipt unknown) and returns 200', async () => {
    tables.inbound_payment_notices = { firsts: [parked()], selects: [], updates: [], calls: [] };
    tables.invoices = { firsts: [null, { id: 'inv-1', invoice_number: 'WPC-2026-0500', customer_id: 'cust-1', status: 'paid', payment_method: 'zelle', payment_recorded_by: 'Adam', payment_reference: 'Pat Doe' }], selects: [], updates: [], calls: [] }; // [direct-dup read, post-commit re-read]
    OpenBalance.openSelfPayInvoicesByAmountDue.mockResolvedValueOnce([{ id: 'inv-1', invoice_number: 'WPC-2026-0500', customer_id: 'cust-1', total: '117.00', credit_applied: 0 }]);
    recordManualPayment.mockRejectedValueOnce(new Error('receipt stamp exploded'));
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, invoice: expect.objectContaining({ id: 'inv-1', status: 'paid' }), receipt: null });
    });
    const updates = tables.inbound_payment_notices.calls.filter(([m]) => m === 'update').map(([, p]) => p);
    expect(updates[1]).toMatchObject({ status: 'applied', matched_invoice_id: 'inv-1' });
  });
});

describe('POST /payment-notices/:id/apply — post-commit failure, not ours', () => {
  test('a paid invoice under the same recorder but a different tender / reference is NOT this settlement — parks apply_failed (uncertain), 500 surfaces', async () => {
    tables.inbound_payment_notices = { firsts: [parked()], selects: [], updates: [], calls: [] };
    tables.invoices = { firsts: [null, { id: 'inv-1', status: 'paid', payment_method: 'check', payment_recorded_by: 'Adam', payment_reference: 'Pat Doe' }], selects: [], updates: [], calls: [] }; // [direct-dup read, post-commit re-read]
    OpenBalance.openSelfPayInvoicesByAmountDue.mockResolvedValueOnce([{ id: 'inv-1', invoice_number: 'WPC-2026-0500', customer_id: 'cust-1', total: '117.00', credit_applied: 0 }]);
    recordManualPayment.mockRejectedValueOnce(new Error('db blip'));
    await withServer(async (call) => {
      const r = await call('POST', '/payment-notices/notice-1/apply', { invoiceId: 'inv-1' });
      expect(r.status).toBe(500);
    });
    const updates = tables.inbound_payment_notices.calls.filter(([m]) => m === 'update').map(([, p]) => p);
    expect(updates[1]).toMatchObject({ status: 'parked', park_reason: 'apply_failed', matched_invoice_id: null });
    expect(updates[1].apply_error).toMatch(/uncertain/);
  });
});

describe('POST /payment-notices/:id/ignore', () => {
  test('parked → ignored; a non-parked notice is a 409; unknown is a 404', async () => {
    tables.inbound_payment_notices = { firsts: [{ status: 'applied' }, null], selects: [], updates: [1, 0, 0], calls: [] };
    await withServer(async (call) => {
      expect((await call('POST', '/payment-notices/notice-1/ignore')).body).toEqual({ ok: true });
      const r = await call('POST', '/payment-notices/notice-1/ignore');
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ error: 'Payment notice is applied, not parked', status: 'applied' });
      expect((await call('POST', '/payment-notices/nope/ignore')).status).toBe(404);
    });
    expect(tables.inbound_payment_notices.calls[0]).toEqual(['where', { id: 'notice-1', status: 'parked' }]);
    // Only the resolved notice closes its review alert.
    expect(closeAdminAlertKeys).toHaveBeenCalledTimes(1);
    expect(closeAdminAlertKeys).toHaveBeenCalledWith(db, ['zelle-notice:notice-1'], 'zelle notice ignored', { resolution: 'Ignored on the Invoices page' });
  });

  test('an alert close that fails never fails the resolution', async () => {
    tables.inbound_payment_notices = { firsts: [], selects: [], updates: [1], calls: [] };
    closeAdminAlertKeys.mockRejectedValueOnce(new Error('notifications table locked'));
    await withServer(async (call) => { expect((await call('POST', '/payment-notices/notice-1/ignore')).body).toEqual({ ok: true }); });
  });
});
