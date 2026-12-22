process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((sql) => sql);
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/invoice', () => ({
  createFromService: jest.fn(),
  CANCELLED_SERVICE_RESOLVED_STATUSES: ['void', 'refunded', 'canceled', 'cancelled'],
}));
// Payer ownership comes from the canonical resolver (active payers only).
jest.mock('../services/payer', () => ({ resolveForInvoice: jest.fn(async () => ({ payerId: null })) }));
jest.mock('../services/autopay-eligibility', () => ({
  customerOnAutopay: jest.fn(),
  // SQL is ignored by the chain mock; just needs the { sql, binding } shape.
  autopayActivePredicate: jest.fn(() => ({ sql: '(true)', binding: '2026-01-01' })),
}));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async () => 'https://short/pay'),
  invoiceShortCodePrefix: jest.fn(() => 'INV'),
}));
jest.mock('../utils/portal-url', () => ({ publicPortalUrl: jest.fn(() => 'https://portal') }));
jest.mock('../services/intelligence-bar/dashboard-tools', () => ({
  executeDashboardTool: jest.fn(),
  INTERNAL_TEST_CUSTOMERS: [],
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const users = { admin: { id: 'admin-1', role: 'admin' }, tech: { id: 'tech-1', role: 'technician' } };
    const user = users[token];
    if (!user) return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = user;
    req.technicianId = user.id;
    req.techRole = user.role;
    return next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (req, res, next) => (['admin', 'technician'].includes(req.techRole) ? next() : res.status(403).json({ error: 'Access denied' })),
}));

const express = require('express');
const db = require('../models/db');
const InvoiceService = require('../services/invoice');
const PayerService = require('../services/payer');
const { customerOnAutopay } = require('../services/autopay-eligibility');
const { executeDashboardTool } = require('../services/intelligence-bar/dashboard-tools');
const router = require('../routes/admin-billing-recovery');

// Chainable knex query-builder mock. Builder methods return `this`; terminal
// `.first()`/`.insert()` resolve to configured values and `await qb` resolves
// to `rows` (the `.orderBy(...)` terminal in GET /leaks).
function makeQB({ rows = [], first = null, insert = undefined } = {}) {
  const qb = {};
  ['join', 'leftJoin', 'where', 'whereIn', 'whereRaw', 'whereNull', 'whereNot', 'whereNotIn', 'orWhere', 'select', 'orderBy', 'orderByRaw', 'forUpdate']
    .forEach((m) => { qb[m] = jest.fn(() => qb); });
  qb.modify = jest.fn((fn) => { fn(qb); return qb; });
  qb.first = jest.fn(() => Promise.resolve(first));
  qb.insert = jest.fn(() => Promise.resolve(insert));
  qb.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
  return qb;
}

// Install a db.transaction(cb) whose trx(table) serves the in-lock tables
// from routeTable and every other read (the billability assessment, which
// runs inside the lock) from the db mock, and supports trx.raw / schema.
function installTransaction(routeTable = () => { throw new Error('no trx tables'); }) {
  db.transaction = jest.fn(async (cb) => {
    const trx = (arg) => {
      try { return routeTable(arg); } catch { /* fall through to the db mock */ }
      try { return db(arg); } catch { /* strict db mocks: serve the lock reads below */ }
      // billVisit's owner lookup + customer row lock (taken before the assessment).
      if (arg === 'scheduled_services') return makeQB({ first: { customer_id: 'cust-1' } });
      if (arg === 'customers') return makeQB({ first: { id: 'cust-1' } });
      throw new Error(`unexpected trx table ${JSON.stringify(arg)}`);
    };
    trx.raw = jest.fn((sql) => (typeof sql === 'string' ? sql : Promise.resolve()));
    trx.schema = db.schema;
    return cb(trx);
  });
}

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/billing-recovery', router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
async function withServer(fn) {
  const { server, baseUrl } = appServer();
  try { return await fn(baseUrl); } finally { await new Promise((r) => server.close(r)); }
}

const BILLABLE_VISIT = {
  scheduled_service_id: 'ss-1', service_record_id: 'sr-1', service_type: 'Quarterly Pest Control Service',
  estimated_price: '129.00', prepaid_amount: null, ss_callback: false, sr_callback: false,
  sr_status: 'completed', service_date: '2026-04-14', completed_at: '2026-04-14T15:00:00Z',
  customer_id: 'cust-1', monthly_rate: '0', property_type: 'residential', payer_id: null,
  autopay_enabled: true, autopay_paused_until: null, ach_status: null,
};

describe('admin billing-recovery routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Refusals now surface from inside the mint transaction.
    installTransaction();
    // Current schema: the billing-mode columns are probed before they are read.
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(false) };
  });

  test('technician cannot bill a visit (write requires admin)', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer tech', 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(res.status).toBe(403);
      expect(InvoiceService.createFromService).not.toHaveBeenCalled();
    });
  });

  test('billing an autopay-covered visit is blocked (canonical double-bill guard)', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: BILLABLE_VISIT });
      throw new Error(`unexpected table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(true); // canonical helper says on autopay
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body.error).toMatch(/autopay/i);
      // Fail closed on an unreadable payment method (GH Codex P1).
      expect(customerOnAutopay).toHaveBeenCalledWith(expect.objectContaining({ id: 'cust-1' }), expect.objectContaining({ failClosed: true }));
      expect(InvoiceService.createFromService).not.toHaveBeenCalled();
    });
  });

  test('billing a true-leak visit creates a draft invoice and records the actor', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: BILLABLE_VISIT });
      throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(false);
    const dispositionQB = makeQB({ first: null });
    installTransaction((arg) => {
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error(`unexpected trx table ${arg}`);
    });
    InvoiceService.createFromService.mockResolvedValue({ id: 'inv-1', total: '129.00', status: 'draft', token: 'tok', customer_id: 'cust-1' });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      // The route holds the schedule.invoice.mint advisory lock, so its
      // transaction MUST be threaded through (codex #3344 r6 P1) — an
      // un-threaded replay mint requests the same lock on a second
      // connection and self-deadlocks until timeout.
      expect(InvoiceService.createFromService).toHaveBeenCalledWith('sr-1', expect.objectContaining({ useScheduledReplay: true, dueDate: '2026-04-14', database: expect.anything() }));
      // Tax is the calculator's call (exemptions / service taxability /
      // county rates), not a flat per-property_type override: the key must
      // be ABSENT (an explicit 0 would pre-empt TaxCalculator in create()).
      const mintOpts = InvoiceService.createFromService.mock.calls[0][1];
      expect(Object.prototype.hasOwnProperty.call(mintOpts, 'taxRate')).toBe(false);
      expect(dispositionQB.insert).toHaveBeenCalledWith(expect.objectContaining({
        scheduled_service_id: 'ss-1', disposition: 'billed', invoice_id: 'inv-1', actor_user_id: 'admin-1',
      }));
      expect(body.invoice.id).toBe('inv-1');
    });
  });

  // Per-application customers are on autopay BY DESIGN (the saved card is HOW
  // per-visit charges collect), so the autopay guard exempts them (Codex
  // round-7) — and their follow-up rows seed estimated_price NULL by design,
  // so pricing falls back to customers.per_application_fee, mirroring
  // completion billing's precedence (Codex round-11; never monthly_rate).
  test('a per-application autopay visit with no row price bills the customer-level fee', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, estimated_price: null, monthly_rate: '55.30' } });
      if (arg === 'customers') return makeQB({ first: { billing_mode: 'per_application', per_application_fee: '55.30' } });
      throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(true); // per-app = on autopay by design
    const dispositionQB = makeQB({ first: null });
    installTransaction((arg) => {
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error(`unexpected trx table ${arg}`);
    });
    InvoiceService.createFromService.mockResolvedValue({ id: 'inv-2', total: '55.30', status: 'draft', token: 'tok', customer_id: 'cust-1' });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(res.status).toBe(200);
      expect(InvoiceService.createFromService).toHaveBeenCalledWith('sr-1', expect.objectContaining({ amount: 55.3 }));
      expect(dispositionQB.insert).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'billed', invoice_id: 'inv-2' }));
    });
  });

  // GATE_STAMPED_ZERO_FREE (owner ruling 2026-09-28): a STAMPED 0 — as
  // opposed to the genuinely-blank row the test above covers — must never
  // reach the per-application fee either, once the gate is on. Off is
  // byte-identical to today (the fee still bills, same as a blank row).
  describe('a stamped $0 row (not a blank one) — GATE_STAMPED_ZERO_FREE', () => {
    afterEach(() => { delete process.env.GATE_STAMPED_ZERO_FREE; });

    test('off: bills the per_application_fee, same as today', async () => {
      db.mockImplementation((arg) => {
        if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, estimated_price: 0, monthly_rate: '55.30' } });
        if (arg === 'customers') return makeQB({ first: { billing_mode: 'per_application', per_application_fee: '55.30' } });
        throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
      });
      customerOnAutopay.mockResolvedValue(true);
      const dispositionQB = makeQB({ first: null });
      installTransaction((arg) => {
        if (arg === 'invoices') return makeQB({ first: null });
        if (arg === 'visit_billing_dispositions') return dispositionQB;
        throw new Error(`unexpected trx table ${arg}`);
      });
      InvoiceService.createFromService.mockResolvedValue({ id: 'inv-3', total: '55.30', status: 'draft', token: 'tok', customer_id: 'cust-1' });
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
          method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
        });
        expect(res.status).toBe(200);
        expect(InvoiceService.createFromService).toHaveBeenCalledWith('sr-1', expect.objectContaining({ amount: 55.3 }));
      });
    });

    test('on: refuses with "no price to invoice" — never the fee', async () => {
      process.env.GATE_STAMPED_ZERO_FREE = 'true';
      db.mockImplementation((arg) => {
        if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, estimated_price: 0, monthly_rate: '55.30' } });
        if (arg === 'customers') return makeQB({ first: { billing_mode: 'per_application', per_application_fee: '55.30' } });
        throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
      });
      customerOnAutopay.mockResolvedValue(true);
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
          method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
        });
        const body = await res.json();
        expect(res.status).toBe(422);
        expect(body.error).toMatch(/no price/i);
        expect(InvoiceService.createFromService).not.toHaveBeenCalled();
      });
    });
  });

  test('a per-application visit with neither row price nor fee still 422s (no invented amount)', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, estimated_price: null, monthly_rate: '55.30' } });
      if (arg === 'customers') return makeQB({ first: { billing_mode: 'per_application', per_application_fee: null } });
      throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(true);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.error).toMatch(/no price/i);
      expect(InvoiceService.createFromService).not.toHaveBeenCalled();
    });
  });

  test('a per-application consultation (Waves Assessment) with no row price 422s — never the plan fee', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, service_type: 'Waves Assessment', estimated_price: null, monthly_rate: '31.67' } });
      if (arg === 'customers') return makeQB({ first: { billing_mode: 'per_application', per_application_fee: '95.00' } });
      throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(true);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      const body = await res.json();
      expect(res.status).toBe(422);
      expect(body.error).toMatch(/no price/i);
      expect(InvoiceService.createFromService).not.toHaveBeenCalled();
    });
  });

  test('a LEGACY (no billing_mode) customer with no row price still 422s — the fee fallback is per-app only', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, estimated_price: null } });
      if (arg === 'customers') return makeQB({ first: { billing_mode: null, per_application_fee: null } });
      throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(false);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(res.status).toBe(422);
      expect(InvoiceService.createFromService).not.toHaveBeenCalled();
    });
  });

  test('billing a payer-billed visit is blocked (self-pay only v1)', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: BILLABLE_VISIT });
      throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(false);
    // The canonical resolver says an ACTIVE payer owns this visit.
    PayerService.resolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-1' });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body.error).toMatch(/payer/i);
      expect(InvoiceService.createFromService).not.toHaveBeenCalled();
    });
  });

  test('billing a partially-prepaid visit is blocked (credit must be applied)', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, estimated_price: '150.00', prepaid_amount: '50.00' } });
      throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(false);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body.error).toMatch(/partial prepayment/i);
      expect(InvoiceService.createFromService).not.toHaveBeenCalled();
    });
  });

  test('billing an incomplete (office-handoff) visit is blocked', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, sr_status: 'incomplete' } });
      throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(false);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(res.status).toBe(422);
      expect(InvoiceService.createFromService).not.toHaveBeenCalled();
    });
  });

  test('billing an always-free-type visit is blocked (write path enforces the allowlist)', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, service_type: 'Estimate service' } });
      throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(false);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body.error).toMatch(/no-cost/i);
      expect(InvoiceService.createFromService).not.toHaveBeenCalled();
    });
  });

  test('billing a visit that already has an invoice is blocked', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: BILLABLE_VISIT });
      throw new Error(`unexpected direct table ${JSON.stringify(arg)}`);
    });
    customerOnAutopay.mockResolvedValue(false);
    installTransaction((arg) => {
      if (arg === 'invoices') return makeQB({ first: { id: 'existing-inv' } });
      throw new Error(`unexpected trx table ${arg}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/bill`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(res.status).toBe(409);
      expect(InvoiceService.createFromService).not.toHaveBeenCalled();
    });
  });

  test('dismiss records an intentionally-free disposition with reason and actor', async () => {
    const dispositionQB = makeQB({ first: null });
    installTransaction((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { scheduled_service_id: 'ss-1', completed_at: '2026-06-18', service_record_id: 'sr-1' } });
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error(`unexpected trx table ${JSON.stringify(arg)}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/dismiss`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'in-window rodent trap check' }),
      });
      expect(res.status).toBe(200);
      expect(dispositionQB.insert).toHaveBeenCalledWith(expect.objectContaining({
        scheduled_service_id: 'ss-1', disposition: 'intentionally_free', reason: 'in-window rodent trap check', actor_user_id: 'admin-1',
      }));
    });
  });

  test('dismiss is blocked when the visit is already invoiced (eligibility rechecked in-lock)', async () => {
    installTransaction((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { scheduled_service_id: 'ss-1', completed_at: '2026-06-18', service_record_id: 'sr-1' } });
      if (arg === 'invoices') return makeQB({ first: { id: 'inv-x' } });
      throw new Error(`unexpected trx table ${JSON.stringify(arg)}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/dismiss`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'x' }),
      });
      expect(res.status).toBe(409);
    });
  });

  test('GET /unsent-drafts shapes rows, sums the total and filters never-sent drafts only', async () => {
    const rows = [
      { invoice_id: 'inv-1', invoice_number: 'WPC-2026-0001', total: '129.00', created_at: '2026-05-02T15:00:00Z', customer_id: 'cust-1', first_name: 'Tyler', last_name: 'Levin', scheduled_date: '2026-05-01', completed_at: '2026-05-01T15:00:00Z', service_type: 'Pest Control', visit_marked_free: true },
      { invoice_id: 'inv-2', invoice_number: 'WPC-2026-0002', total: '55.30', created_at: '2026-06-02T15:00:00Z', customer_id: 'cust-2', first_name: 'Jane', last_name: 'Doe', scheduled_date: new Date('2026-06-01T00:00:00Z'), completed_at: '2026-06-01T15:00:00Z', service_type: null, visit_marked_free: false },
    ];
    const qb = makeQB({ rows });
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.i) return qb;
      throw new Error(`unexpected table ${JSON.stringify(arg)}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/unsent-drafts?days=999`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.window_days).toBe(365); // clampDays
      expect(body.summary).toEqual({ count: 2, total: 184.3 });
      expect(body.drafts[0]).toMatchObject({ invoice_id: 'inv-1', total: 129, first_name: 'Tyler', scheduled_date: '2026-05-01', visit_marked_free: true });
      expect(body.drafts[1].visit_marked_free).toBe(false);
    });
    // Never sent, no pending scheduled send, not payer-billed, older than 24 h.
    expect(qb.where).toHaveBeenCalledWith('i.status', 'draft');
    expect(qb.whereNull.mock.calls.map(([c]) => c)).toEqual(['i.sent_at', 'i.sms_sent_at', 'i.email_sent_at', 'i.payer_id']);
    const raws = qb.whereRaw.mock.calls.map(([sql]) => sql);
    expect(raws).toEqual(expect.arrayContaining([
      "i.created_at < now() - interval '24 hours'",
      '(i.scheduled_send_at IS NULL OR i.scheduled_send_at <= now())',
      "(ss.status = 'completed' OR sr.status = 'completed')",
    ]));
  });

  test('GET /unsent-drafts is admin-only and answers 500 on a query failure', async () => {
    db.mockImplementation(() => { throw new Error('boom'); });
    await withServer(async (baseUrl) => {
      expect((await fetch(`${baseUrl}/admin/billing-recovery/unsent-drafts`, { headers: { Authorization: 'Bearer tech' } })).status).toBe(403);
      expect((await fetch(`${baseUrl}/admin/billing-recovery/unsent-drafts`, { headers: { Authorization: 'Bearer admin' } })).status).toBe(500);
    });
  });

  test('GET /leaks splits true leaks from needs-review by monthly_rate', async () => {
    const rows = [
      { scheduled_service_id: 'ss-1', service_record_id: 'sr-1', service_type: 'Quarterly Pest Control Service', estimated_price: '129.00', prepaid_amount: '0', completed_at: '2026-06-18', customer_id: 'cust-1', first_name: 'Tyler', last_name: 'Levin', monthly_rate: '0', waveguard_tier: null },
      { scheduled_service_id: 'ss-2', service_record_id: 'sr-2', service_type: 'Pest Control', estimated_price: '200.00', prepaid_amount: '0', completed_at: '2026-06-10', customer_id: 'cust-2', first_name: 'Jane', last_name: 'Doe', monthly_rate: '49.00', waveguard_tier: 'Gold' },
      { scheduled_service_id: 'ss-3', service_record_id: 'sr-3', service_type: 'Pest Control', estimated_price: '150.00', prepaid_amount: '50.00', completed_at: '2026-06-05', customer_id: 'cust-3', first_name: 'Sam', last_name: 'Park', monthly_rate: '0', waveguard_tier: null },
      { scheduled_service_id: 'ss-4', service_record_id: 'sr-4', service_type: 'WDO Inspection Service', estimated_price: '125.00', prepaid_amount: '0', completed_at: '2026-06-04', customer_id: 'cust-4', first_name: 'Wendy', last_name: 'Ono', monthly_rate: '0', waveguard_tier: null },
    ];
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
      if (arg === 'annual_prepay_terms as t') return makeQB({ rows: [] });
      throw new Error(`unexpected table ${JSON.stringify(arg)}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.summary.leak_visits).toBe(1);
      expect(body.summary.leak_dollars).toBe(129);
      expect(body.summary.review_visits).toBe(3); // monthly-rate + partial-prepay + inspection(ambiguous)
      expect(body.leaks[0].customer).toBe('Tyler Levin');
      expect(body.needs_review.map((r) => r.customer)).toEqual(expect.arrayContaining(['Jane Doe', 'Sam Park', 'Wendy Ono']));
      expect(Object.fromEntries(body.needs_review.map((r) => [r.customer, r.review_reasons])))
        .toEqual({ 'Jane Doe': ['monthly'], 'Sam Park': ['partial_prepay'], 'Wendy Ono': ['service_type'] });
      expect(body.leaks[0].review_reasons).toEqual([]);
    });
  });

  test('GET /leaks fails when it cannot read prepay holds, and never lists a held visit as billable', async () => {
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) {
        return makeQB({ rows: [{ scheduled_service_id: 'held', service_record_id: 'sr-held', service_type: 'Quarterly Pest Control Service', estimated_price: '129.00', prepaid_amount: '0', completed_at: '2026-06-18', customer_id: 'cust-1', first_name: 'Pat', last_name: 'Example', monthly_rate: '0' }] });
      }
      return makeQB({ rows: [] });
    });
    db.schema = {
      hasColumn: jest.fn(async (_table, column) => {
        if (column === 'paf_held_term_id') throw new Error('column read failed');
        return true;
      }),
      hasTable: jest.fn().mockResolvedValue(false),
    };
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } });
      expect({ status: res.status, body: await res.json() }).toEqual({ status: 500, body: { error: 'Failed to load uninvoiced visits' } });
    });
    delete db.schema;
  });

  test('GET /leaks gives every reason a visit needs review, so the page never shows a wrong one', async () => {
    const row = (id, extra) => ({
      scheduled_service_id: id, service_record_id: `sr-${id}`, service_type: 'Quarterly Pest Control Service',
      estimated_price: '129.00', prepaid_amount: '0', completed_at: '2026-06-18', customer_id: `cust-${id}`,
      first_name: 'Pat', last_name: 'Example', monthly_rate: '0', waveguard_tier: null, ...extra,
    });
    const rows = [
      // the monthly cron skips per-application customers, so their monthly_rate is no reason of its own
      row('per-app', { billing_mode: 'per_application', monthly_rate: '49.00' }),
      row('rodent', { billing_mode: 'per_application', prepaid_amount: '40.00', service_type: 'Rodent Trap Service' }),
      // Bill ignores a stale annual stamp, so this visit is not "part paid": it can still be billed here
      row('ended', { prepaid_amount: '40.00', prepaid_method: 'annual_prepay_invoice' }),
      // billed on its trip's combined invoice, which was voided or could not be read: Bill refuses both
      row('combined', { source_estimate_id: 'est-1', billing_mode: 'per_application', estimated_price: null, per_application_fee: '55.00' }),
      row('combined-unread', { source_estimate_id: 'est-1', billing_mode: 'per_application', estimated_price: null, per_application_fee: '55.00' }),
      // coverage that cannot be read: neither an ended prepay nor a safe one-click leak
      row('unverified', { prepaid_amount: '40.00', prepaid_method: 'annual_prepay_invoice' }),
      row('unread', {}),
      // one read failed and the combined invoice needs a review: both are said
      row('un-combined', { source_estimate_id: 'est-1', billing_mode: 'per_application', estimated_price: null, per_application_fee: '55.00' }),
      // the prepay cannot be read, but the combined invoice pays for it: it leaves the list
      row('unread-but-paid', { source_estimate_id: 'est-1', billing_mode: 'per_application', estimated_price: null, per_application_fee: '55.00' }),
    ];
    const covers = jest.spyOn(require('../services/annual-prepay-renewals'), 'annualPrepayCoversVisit')
      .mockImplementation(async (visit, conn, { throwOnError } = {}) => {
        if (visit.id.startsWith('un') && throwOnError) throw new Error('coverage unverifiable');
        return false;
      });
    const verdict = jest.spyOn(require('../services/billing-lane'), 'siblingInvoiceCoverageVerdict')
      .mockImplementation(async (visit) => {
        if (['combined', 'un-combined'].includes(visit.id)) return { status: 'needs_review' };
        if (visit.id === 'unread-but-paid') return { status: 'covered' };
        throw new Error('combined invoice unreadable');
      });
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
      if (arg === 'annual_prepay_terms as t') return makeQB({ rows: [] });
      throw new Error(`unexpected table ${JSON.stringify(arg)}`);
    });
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(false) };
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.leaks).toEqual([]);
      expect(Object.fromEntries(body.needs_review.map((r) => [r.scheduled_service_id, r.review_reasons]))).toEqual({
        'per-app': ['per_application'],
        rodent: ['partial_prepay', 'per_application', 'service_type'],
        ended: ['prepay_not_covering'],
        combined: ['combined_invoice', 'per_application'],
        'combined-unread': ['coverage_unchecked', 'per_application'],
        unverified: ['coverage_unchecked'],
        unread: ['coverage_unchecked'],
        'un-combined': ['coverage_unchecked', 'combined_invoice', 'per_application'],
      });

      // the prepay bills cannot be read either: the combined invoice is still named
      db.mockImplementation((arg) => {
        if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
        throw new Error('annual_prepay_terms is unreadable');
      });
      const unread = await (await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } })).json();
      expect(unread.needs_review.find((r) => r.scheduled_service_id === 'combined').review_reasons).toEqual(['combined_invoice', 'coverage_unchecked', 'per_application']);
    });
    covers.mockRestore();
    verdict.mockRestore();
    delete db.schema;
  });

  test('GET /leaks surfaces per-application fee-only visits under needs_review with the fee as price', async () => {
    // Per-app follow-up rows seed estimated_price NULL by design — the
    // effective price is customers.per_application_fee, and per-app
    // customers surface (they're autopay-active BY DESIGN) but always in
    // needs_review, never as one-click leaks (Codex round-12).
    const rows = [
      { scheduled_service_id: 'ss-1', service_record_id: 'sr-1', service_type: 'Quarterly Pest Control Service', estimated_price: '129.00', prepaid_amount: '0', completed_at: '2026-06-18', customer_id: 'cust-1', first_name: 'Tyler', last_name: 'Levin', monthly_rate: '0', waveguard_tier: null },
      { scheduled_service_id: 'ss-5', service_record_id: 'sr-5', service_type: 'Pest Control', estimated_price: null, prepaid_amount: null, completed_at: '2026-06-12', customer_id: 'cust-5', first_name: 'Taras', last_name: 'Malyshev', monthly_rate: '55.30', waveguard_tier: null, billing_mode: 'per_application', per_application_fee: '55.30' },
    ];
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(false) };
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
      if (arg === 'annual_prepay_terms as t') return makeQB({ rows: [] });
      throw new Error(`unexpected table ${JSON.stringify(arg)}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.leaks.map((r) => r.customer)).toEqual(['Tyler Levin']);
      const perApp = body.needs_review.find((r) => r.customer === 'Taras Malyshev');
      expect(perApp).toBeDefined();
      expect(perApp.price).toBe(55.3);
      expect(perApp.billing_mode).toBe('per_application');
    });
    delete db.schema;
  });

  test('GET /leaks includes a status-only completion (no service_records row) as completed_no_service_record, not billable', async () => {
    const rows = [
      { scheduled_service_id: 'ss-1', service_record_id: 'sr-1', service_type: 'Quarterly Pest Control Service', estimated_price: '129.00', prepaid_amount: '0', completed_at: '2026-06-18', customer_id: 'cust-1', first_name: 'Tyler', last_name: 'Levin', monthly_rate: '0', waveguard_tier: null },
      { scheduled_service_id: 'ss-9', service_record_id: null, service_type: 'Pest Control', estimated_price: '99.00', prepaid_amount: '0', completed_at: '2026-06-17', scheduled_date: '2026-06-17', customer_id: 'cust-9', first_name: 'Nora', last_name: 'Quill', monthly_rate: '0', waveguard_tier: null },
    ];
    let qb;
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) { qb = makeQB({ rows }); return qb; }
      if (arg === 'annual_prepay_terms as t') return makeQB({ rows: [] });
      throw new Error(`unexpected table ${JSON.stringify(arg)}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      // The SQL predicate admits sr-less rows whose scheduled_services row is completed.
      const predicates = qb.whereRaw.mock.calls.map((c) => c[0]);
      expect(predicates).toEqual(expect.arrayContaining([
        expect.stringContaining("sr.id IS NULL AND ss.status = 'completed'"),
      ]));
      expect(predicates).not.toEqual(expect.arrayContaining(["sr.status = 'completed'"]));
      const statusOnly = body.leaks.find((r) => r.scheduled_service_id === 'ss-9');
      expect(statusOnly).toBeDefined();
      expect(statusOnly.leak_kind).toBe('completed_no_service_record');
      expect(statusOnly.billable).toBe(false);
      expect(statusOnly.scheduled_date).toBe('2026-06-17');
      expect(body.leaks.find((r) => r.scheduled_service_id === 'ss-1').leak_kind).toBe('uninvoiced');
      expect(body.summary.leak_visits).toBe(2);
    });
  });

  // pg returns a DATE column as a JS Date at UTC midnight (the server runs
  // in UTC). Reading that instant in ET gave the PREVIOUS day, so "Open
  // completion" opened the dispatch day before the visit and could not find it.
  test('GET /leaks keeps a DATE scheduled_date on its own calendar day for the deep link', async () => {
    const rows = [
      { scheduled_service_id: 'ss-9', service_record_id: null, service_type: 'Pest Control', estimated_price: '99.00', prepaid_amount: '0', completed_at: '2026-06-17T16:00:00Z', scheduled_date: new Date(Date.UTC(2026, 5, 17)), customer_id: 'cust-9', first_name: 'Nora', last_name: 'Quill', monthly_rate: '0', waveguard_tier: null },
    ];
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
      if (arg === 'annual_prepay_terms as t') return makeQB({ rows: [] });
      throw new Error(`unexpected table ${JSON.stringify(arg)}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.leaks[0].scheduled_date).toBe('2026-06-17');
    });
  });

  // A Waves Assessment is an advisory walkthrough, not an application: the
  // plan's per-application fee must never price it (it read as a $95 leak).
  test('GET /leaks drops unpriced consultations in SQL and never prices one with the fee', async () => {
    const rows = [
      { scheduled_service_id: 'ss-6', service_record_id: 'sr-6', service_type: 'Waves Assessment', estimated_price: '75.00', prepaid_amount: null, completed_at: '2026-06-12', customer_id: 'cust-6', first_name: 'Ada', last_name: 'Priced', monthly_rate: '31.67', waveguard_tier: 'Bronze', billing_mode: 'per_application', per_application_fee: '95.00' },
      { scheduled_service_id: 'ss-7', service_record_id: 'sr-7', service_type: 'Waves Assessment', estimated_price: null, prepaid_amount: null, completed_at: '2026-06-11', customer_id: 'cust-7', first_name: 'Ben', last_name: 'Unpriced', monthly_rate: '31.67', waveguard_tier: 'Bronze', billing_mode: 'per_application', per_application_fee: '95.00' },
    ];
    let qb;
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(false) };
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) { qb = makeQB({ rows }); return qb; }
      throw new Error(`unexpected table ${JSON.stringify(arg)}`);
    });
    const { CONSULTATION_SERVICE_TYPE_SQL_REGEX } = require('../services/no-cost-visit-types');
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      // The SQL filter keeps a consultation only on its own row price.
      expect(qb.whereRaw).toHaveBeenCalledWith(
        "NOT (COALESCE(ss.service_type, '') ~* ? AND COALESCE(ss.estimated_price, 0) <= 0)",
        [CONSULTATION_SERVICE_TYPE_SQL_REGEX],
      );
      const priced = body.needs_review.find((r) => r.scheduled_service_id === 'ss-6');
      expect(priced.price).toBe(75);
      // Had one slipped through, the JS mirror still never reaches the fee.
      const unpriced = body.needs_review.find((r) => r.scheduled_service_id === 'ss-7');
      expect(unpriced.price).toBe(0);
    });
    delete db.schema;
  });

  test('GET /leaks names a voided invoice on the visit so the operator checks for its replacement', async () => {
    const rows = [
      { scheduled_service_id: 'ss-1', service_record_id: 'sr-1', service_type: 'Quarterly Pest Control Service', estimated_price: '117.00', prepaid_amount: '0', completed_at: '2026-06-18', customer_id: 'cust-1', first_name: 'Tyler', last_name: 'Levin', monthly_rate: '0', waveguard_tier: null, voided_invoice_number: 'WPC-2026-0598' },
      { scheduled_service_id: 'ss-2', service_record_id: 'sr-2', service_type: 'Quarterly Pest Control Service', estimated_price: '117.00', prepaid_amount: '0', completed_at: '2026-06-17', customer_id: 'cust-2', first_name: 'Jane', last_name: 'Doe', monthly_rate: '0', waveguard_tier: null, voided_invoice_number: null },
    ];
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
      if (arg === 'annual_prepay_terms as t') return makeQB({ rows: [] });
      throw new Error(`unexpected table ${JSON.stringify(arg)}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.leaks.find((r) => r.scheduled_service_id === 'ss-1').voided_invoice_number).toBe('WPC-2026-0598');
      expect(body.leaks.find((r) => r.scheduled_service_id === 'ss-2').voided_invoice_number).toBeNull();
    });
  });

  // "Billed elsewhere": another invoice (a plan prepay, a two-home invoice, a
  // duplicate row's invoice) already bills the visit. The row leaves the
  // queue, revenue is untouched, and the covering invoice is recorded.
  describe('POST /:id/billed-elsewhere', () => {
    const VISIT = { id: 'ss-1', completed_at: '2026-10-24T15:00:00Z', customer_id: 'cust-1', account_id: 'acct-1', service_record_id: 'sr-1', service_record_status: 'completed', estimated_price: '117.00', service_type: 'Quarterly Pest Control Service' };
    const COVER = { id: 'inv-cover', invoice_number: 'WPC-2026-0600', status: 'viewed', total: '210.60', scheduled_service_id: null, service_record_id: null, customer_id: 'cust-1', account_id: 'acct-1' };
    function routeTables({ visit = VISIT, own = null, cover = COVER, existing = null, existingInvoiceStatus = null, openAttempt = null, packet = null } = {}) {
      const dispositionQB = makeQB({ first: existing });
      dispositionQB.del = jest.fn(() => Promise.resolve(1));
      const invoicesQB = makeQB();
      // First read: the visit's own invoice; second: a stale disposition's invoice.
      invoicesQB.first = jest.fn().mockResolvedValueOnce(own).mockResolvedValueOnce(existingInvoiceStatus ? { status: existingInvoiceStatus } : null);
      installTransaction((arg) => {
        if (typeof arg === 'object' && arg.ss) return makeQB({ first: visit });
        if (typeof arg === 'object' && arg.i) return makeQB({ first: cover });
        if (arg === 'invoices') return invoicesQB;
        if (arg === 'visit_billing_dispositions') return dispositionQB;
        if (arg === 'service_completion_attempts') return makeQB({ first: openAttempt });
        // The packet-ownership guard (scheduled-invoice-mint): visit row, then its saved closeout.
        if (arg === 'scheduled_services') return makeQB({ first: { visit_id: packet ? 'visit-1' : null } });
        if (arg === 'visit_completion_packets') return makeQB({ first: packet });
        throw new Error(`unexpected trx table ${JSON.stringify(arg)}`);
      });
      return { dispositionQB };
    }
    const markElsewhere = (baseUrl, body) => fetch(`${baseUrl}/admin/billing-recovery/ss-1/billed-elsewhere`, {
      method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    test('records the covering invoice with the note and actor', async () => {
      const { dispositionQB } = routeTables();
      await withServer(async (baseUrl) => {
        const res = await markElsewhere(baseUrl, { invoiceNumber: ' wpc-2026-0600 ', note: 'Two-home invoice' });
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.invoice).toEqual({ id: 'inv-cover', invoice_number: 'WPC-2026-0600', status: 'viewed' });
        expect(dispositionQB.insert).toHaveBeenCalledWith({
          scheduled_service_id: 'ss-1', service_record_id: 'sr-1', disposition: 'billed_elsewhere',
          invoice_id: 'inv-cover', reason: 'Two-home invoice', actor_user_id: 'admin-1',
        });
        expect(dispositionQB.del).not.toHaveBeenCalled();
      });
    });

    test('another profile of the same account may cover the visit', async () => {
      const { dispositionQB } = routeTables({ cover: { ...COVER, customer_id: 'cust-2' } });
      await withServer(async (baseUrl) => {
        expect((await markElsewhere(baseUrl, { invoiceNumber: 'WPC-2026-0600' })).status).toBe(200);
        expect(dispositionQB.insert).toHaveBeenCalled();
      });
    });

    test.each([
      ['no invoice number', {}, {}, 400, /invoiceNumber required/],
      ['a visit that is not completed', { invoiceNumber: 'WPC-2026-0600' }, { visit: { ...VISIT, completed_at: null } }, 422, /not completed/],
      // A status-only visit still runs the completion flow, and an unfinished
      // attempt resumes its mint: either could bill the visit again.
      ['a status-only visit', { invoiceNumber: 'WPC-2026-0600' }, { visit: { ...VISIT, service_record_id: null, service_record_status: null } }, 422, /Finish this visit's closeout first/],
      ['a closeout still finishing', { invoiceNumber: 'WPC-2026-0600' }, { openAttempt: { id: 'att-1' } }, 409, /still finishing/],
      // A saved combined-visit closeout bills every member on one invoice.
      ['a visit its saved closeout bills', { invoiceNumber: 'WPC-2026-0600' }, { packet: { id: 'pkt-1' } }, 409, /billed by its saved visit closeout/],
      ['a visit with its own invoice', { invoiceNumber: 'WPC-2026-0600' }, { own: { id: 'inv-own' } }, 409, /own invoice/],
      ['an unknown invoice', { invoiceNumber: 'WPC-2026-9999' }, { cover: null }, 404, /not found/],
      ['another customer and account', { invoiceNumber: 'WPC-2026-0600' }, { cover: { ...COVER, customer_id: 'cust-9', account_id: 'acct-9' } }, 409, /different customer/],
      ['a draft covering invoice', { invoiceNumber: 'WPC-2026-0600' }, { cover: { ...COVER, status: 'draft' } }, 409, /is draft/],
      ['a void covering invoice', { invoiceNumber: 'WPC-2026-0600' }, { cover: { ...COVER, status: 'void' } }, 409, /is void/],
      ['a visit already handled', { invoiceNumber: 'WPC-2026-0600' }, { existing: { id: 'disp-1', disposition: 'intentionally_free', invoice_id: null } }, 409, /already been handled/],
    ])('refuses %s', async (_label, body, tables, status, error) => {
      const { dispositionQB } = routeTables(tables);
      await withServer(async (baseUrl) => {
        const res = await markElsewhere(baseUrl, body);
        expect(res.status).toBe(status);
        expect((await res.json()).error).toMatch(error);
        expect(dispositionQB.insert).not.toHaveBeenCalled();
      });
    });

    // A covering invoice that is smaller than the visit, or that already
    // bills another visit (a duplicate row's twin), more likely names the
    // wrong row: refused without a note that explains it.
    test.each([
      ['totals less than the visit', { cover: { ...COVER, invoice_number: 'WPC-2026-0309', total: '99.00' }, visit: { ...VISIT, estimated_price: '350.00' } },
        /totals \$99\.00, less than this visit's \$350\.00\. If this row is a duplicate or was never performed, use Mark free/],
      ['already bills another visit', { cover: { ...COVER, invoice_number: 'WPC-2026-0307', total: '58.50', scheduled_service_id: 'ss-twin' }, visit: { ...VISIT, estimated_price: '58.50' } },
        /WPC-2026-0307 already bills another visit\. If this row is a duplicate/],
    ])('a covering invoice that %s needs a note', async (_label, tables, error) => {
      const refused = routeTables(tables);
      await withServer(async (baseUrl) => {
        const res = await markElsewhere(baseUrl, { invoiceNumber: tables.cover.invoice_number });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(error);
        expect(refused.dispositionQB.insert).not.toHaveBeenCalled();
      });
      const noted = routeTables(tables);
      await withServer(async (baseUrl) => {
        const res = await markElsewhere(baseUrl, { invoiceNumber: tables.cover.invoice_number, note: 'Office confirmed the invoice covers this visit' });
        expect(res.status).toBe(200);
        expect(noted.dispositionQB.insert).toHaveBeenCalledWith(expect.objectContaining({ reason: 'Office confirmed the invoice covers this visit' }));
      });
    });

    test('replaces a billed-elsewhere row whose covering invoice was voided', async () => {
      const { dispositionQB } = routeTables({
        existing: { id: 'disp-old', disposition: 'billed_elsewhere', invoice_id: 'inv-old' }, existingInvoiceStatus: 'void',
      });
      await withServer(async (baseUrl) => {
        expect((await markElsewhere(baseUrl, { invoiceNumber: 'WPC-2026-0600' })).status).toBe(200);
        expect(dispositionQB.del).toHaveBeenCalled();
        expect(dispositionQB.insert).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'billed_elsewhere', invoice_id: 'inv-cover' }));
      });
    });
  });

  test('Mark free replaces a billed-elsewhere row whose covering invoice was voided', async () => {
    const dispositionQB = makeQB({ first: { id: 'disp-old', disposition: 'billed_elsewhere', invoice_id: 'inv-old' } });
    dispositionQB.del = jest.fn(() => Promise.resolve(1));
    const invoicesQB = makeQB();
    invoicesQB.first = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 'void' });
    installTransaction((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { scheduled_service_id: 'ss-1', completed_at: '2026-06-18', service_record_id: 'sr-1' } });
      if (arg === 'invoices') return invoicesQB;
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error(`unexpected trx table ${JSON.stringify(arg)}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-1/dismiss`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Covering prepay voided; visit given free' }),
      });
      expect(res.status).toBe(200);
      expect(dispositionQB.del).toHaveBeenCalled();
      expect(dispositionQB.insert).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'intentionally_free' }));
    });
  });

  test('GET /leaks names a billed-elsewhere invoice that died, and only for that disposition', async () => {
    const rows = [
      { scheduled_service_id: 'ss-1', service_record_id: 'sr-1', service_type: 'Quarterly Pest Control Service', estimated_price: '120.00', prepaid_amount: '0', completed_at: '2026-10-24', customer_id: 'cust-1', first_name: 'Colby', last_name: 'Example', monthly_rate: '0', waveguard_tier: null, stale_disposition: 'billed_elsewhere', stale_disposition_invoice_number: 'WPC-2026-0601', stale_disposition_invoice_status: 'void' },
      { scheduled_service_id: 'ss-2', service_record_id: 'sr-2', service_type: 'Quarterly Pest Control Service', estimated_price: '117.00', prepaid_amount: '0', completed_at: '2026-10-23', customer_id: 'cust-2', first_name: 'Ray', last_name: 'Example', monthly_rate: '0', waveguard_tier: null, stale_disposition: 'billed', stale_disposition_invoice_number: 'WPC-2026-0602', stale_disposition_invoice_status: 'void' },
    ];
    let qb;
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) { qb = makeQB({ rows }); return qb; }
      if (arg === 'annual_prepay_terms as t') return makeQB({ rows: [] });
      throw new Error(`unexpected table ${JSON.stringify(arg)}`);
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      // The stale-disposition join is part of the query.
      expect(qb.leftJoin).toHaveBeenCalledWith({ di: 'invoices' }, 'di.id', 'd.invoice_id');
      const back = body.leaks.find((r) => r.scheduled_service_id === 'ss-1');
      expect(back).toEqual(expect.objectContaining({ billed_elsewhere_invoice_number: 'WPC-2026-0601', billed_elsewhere_invoice_status: 'void' }));
      const billedBack = body.leaks.find((r) => r.scheduled_service_id === 'ss-2');
      expect(billedBack.billed_elsewhere_invoice_number).toBeNull();
    });
  });

  // Owner 2026-11-06 "fix": an unpaid annual prepay bill covers visits its term
  // has not stamped yet (a term links its visits only once it is paid), and a paid
  // year never stamps a visit that was already done.
  describe('GET /leaks and an annual prepay bill', () => {
    const leakRow = (id, customerId) => ({
      scheduled_service_id: id, service_record_id: `sr-${id}`, service_type: 'Quarterly Pest Control Service',
      estimated_price: '117.00', prepaid_amount: '0', completed_at: '2026-11-05', customer_id: customerId,
      first_name: 'Pat', last_name: 'Example', monthly_rate: '0', waveguard_tier: null,
    });
    const rows = [leakRow('ss-1', 'cust-1'), leakRow('ss-2', 'cust-1'), leakRow('ss-3', 'cust-2')];
    const neverPaid = { id: 'term-1', customer_id: 'cust-1', status: 'payment_pending', prepay_invoice_number: 'WPC-TEST-0646', has_linked_visit: false };
    const relinked = { id: 'term-2', customer_id: 'cust-2', status: 'payment_pending', prepay_invoice_number: 'WPC-TEST-0647', has_linked_visit: true };
    const fetchLeaks = () => withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/leaks?days=90`, { headers: { Authorization: 'Bearer admin' } });
      expect(res.status).toBe(200);
      return res.json();
    });
    const pairs = (list) => list.map((r) => [r.scheduled_service_id, r.prepay_invoice_number]);
    let bought;
    let paidYears;
    beforeEach(() => {
      paidYears = jest.spyOn(require('../services/annual-prepay-renewals'), 'coveredTermsAsOf').mockImplementation(() => makeQB({ rows: [] }));
    });
    afterEach(() => { bought?.mockRestore(); paidYears.mockRestore(); });

    // The terms read nests its conditions in callbacks: record them on the same builder.
    const termsQB = (terms) => {
      const qb = makeQB({ rows: terms });
      for (const m of ['where', 'orWhere']) qb[m] = jest.fn((arg) => { if (typeof arg === 'function') arg(qb); return qb; });
      return qb;
    };

    test('names a paid year\'s bill on the year\'s own window, from one read of paid and unpaid years', async () => {
      const paidYear = { id: 'term-3', customer_id: 'cust-1', status: 'active', prepay_invoice_number: 'WPC-TEST-0648', has_linked_visit: true };
      const covered = makeQB();
      covered.then = jest.fn(); // a subquery, never a read of its own
      paidYears.mockImplementation(() => covered);
      const reads = [];
      db.mockImplementation((arg) => {
        if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
        if (arg === 'annual_prepay_terms as t') { reads.push(termsQB([paidYear])); return reads[0]; }
        throw new Error(`unexpected table ${JSON.stringify(arg)}`);
      });
      bought = jest.spyOn(require('../services/annual-prepay-renewals'), 'termBoughtVisit')
        .mockImplementation(async (_term, visit) => visit.id === 'ss-2');

      const body = await fetchLeaks();

      expect(body.needs_review.map((r) => [r.scheduled_service_id, r.prepay_invoice_number, r.review_reasons])).toEqual([['ss-2', 'WPC-TEST-0648', ['prepay_bill']]]);
      expect(pairs(body.leaks)).toEqual([['ss-1', null], ['ss-3', null]]);
      expect(reads).toHaveLength(1);
      expect(paidYears).toHaveBeenCalledWith(db, null); // every paid year, past ones too
      expect(reads[0].whereIn).toHaveBeenCalledWith('t.id', covered);
      expect(covered.then).not.toHaveBeenCalled();
      expect(bought).toHaveBeenCalledWith(paidYear, { id: 'ss-2', customer_id: 'cust-1' }, db, {});
    });

    test('names the bill that bought a visit and lists that visit for review, never as a one-click leak', async () => {
      let termQuery;
      db.mockImplementation((arg) => {
        if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
        if (arg === 'annual_prepay_terms as t') { termQuery = termsQB([neverPaid, relinked]); return termQuery; }
        throw new Error(`unexpected table ${JSON.stringify(arg)}`);
      });
      // ss-2 is past the term's sold count (or its window), so the term did not buy it.
      bought = jest.spyOn(require('../services/annual-prepay-renewals'), 'termBoughtVisit')
        .mockImplementation(async (term, visit) => term.id === 'term-1' && visit.id === 'ss-1');

      const body = await fetchLeaks();

      expect(pairs(body.needs_review)).toEqual([['ss-1', 'WPC-TEST-0646']]);
      expect(pairs(body.leaks)).toEqual([['ss-2', null], ['ss-3', null]]);
      // the schedule guard's unpaid picks, kept to a bill the Billed elsewhere step accepts
      expect(termQuery.join).toHaveBeenCalledWith('invoices as inv', 'inv.id', 't.prepay_invoice_id');
      expect(termQuery.whereIn).toHaveBeenCalledWith('t.customer_id', ['cust-1', 'cust-2']);
      expect(termQuery.where).toHaveBeenCalledWith('t.status', 'payment_pending');
      expect(termQuery.whereNotIn).toHaveBeenCalledWith('inv.status', ['void', 'refunded', 'canceled', 'cancelled', 'draft']);
      expect(termQuery.whereNull).toHaveBeenCalledWith('t.dispute_suspended_at');
      // A never-linked term counts on the window first activation would give a payment today; a linked one on
      // its own. Each term is asked only about its own customer's visits.
      const day = expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/);
      expect(bought).toHaveBeenCalledWith(neverPaid, { id: 'ss-1', customer_id: 'cust-1' }, db, { projectFirstActivationOn: day, activationWindow: true });
      expect(bought).toHaveBeenCalledWith(neverPaid, { id: 'ss-2', customer_id: 'cust-1' }, db, { projectFirstActivationOn: day, activationWindow: true });
      expect(bought).toHaveBeenCalledWith(relinked, { id: 'ss-3', customer_id: 'cust-2' }, db, {});
      expect(bought).toHaveBeenCalledTimes(3);
    });

    test('a lookup that fails sends those visits to review, never to the one-click leaks, and the list still loads', async () => {
      const logger = require('../services/logger');
      db.mockImplementation((arg) => {
        if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
        if (arg === 'annual_prepay_terms as t') return makeQB({ rows: [neverPaid, relinked] });
        throw new Error(`unexpected table ${JSON.stringify(arg)}`);
      });
      bought = jest.spyOn(require('../services/annual-prepay-renewals'), 'termBoughtVisit')
        .mockImplementation(async (term) => {
          if (term.id === 'term-1') throw new Error('coverage read failed');
          return true;
        });

      const body = await fetchLeaks();

      // one term's coverage failed: its visits name no bill and say why; the other term still names its bill
      expect(body.leaks).toEqual([]);
      expect(pairs(body.needs_review)).toEqual([['ss-1', null], ['ss-2', null], ['ss-3', 'WPC-TEST-0647']]);
      expect(body.needs_review.map((r) => r.review_reasons)).toEqual([['coverage_unchecked'], ['coverage_unchecked'], ['prepay_bill']]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('coverage of visit ss-1 by prepay term term-1 could not be read'));

      // the term read itself fails: no bill named anywhere
      db.mockImplementation((arg) => {
        if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
        throw new Error('annual_prepay_terms is unreadable');
      });
      const failed = await fetchLeaks();
      expect(failed.leaks).toEqual([]);
      expect(pairs(failed.needs_review)).toEqual([['ss-1', null], ['ss-2', null], ['ss-3', null]]);
      expect(failed.needs_review.every((r) => r.review_reasons.includes('coverage_unchecked'))).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('annual prepay bills could not be read'));
    });

    test('an old prepay stamp adds no second reason when a prepay bill covers the visit', async () => {
      db.mockImplementation((arg) => {
        if (typeof arg === 'object' && arg.ss) return makeQB({ rows: [{ ...rows[0], prepaid_amount: '40.00', prepaid_method: 'annual_prepay_invoice' }] });
        if (arg === 'annual_prepay_terms as t') return makeQB({ rows: [neverPaid] });
        throw new Error(`unexpected table ${JSON.stringify(arg)}`);
      });
      const Renewals = require('../services/annual-prepay-renewals');
      bought = jest.spyOn(Renewals, 'termBoughtVisit').mockResolvedValue(true);
      const covers = jest.spyOn(Renewals, 'annualPrepayCoversVisit').mockResolvedValue(false);
      try {
        expect((await fetchLeaks()).needs_review.map((r) => r.review_reasons)).toEqual([['prepay_bill']]);
      } finally {
        covers.mockRestore();
      }
    });

    test('a visit whose coverage cannot be verified keeps that reason even when a prepay bill matches it', async () => {
      db.mockImplementation((arg) => {
        if (typeof arg === 'object' && arg.ss) return makeQB({ rows });
        if (arg === 'annual_prepay_terms as t') return makeQB({ rows: [neverPaid, relinked] });
        throw new Error(`unexpected table ${JSON.stringify(arg)}`);
      });
      const Renewals = require('../services/annual-prepay-renewals');
      bought = jest.spyOn(Renewals, 'termBoughtVisit').mockResolvedValue(true);
      const covers = jest.spyOn(Renewals, 'annualPrepayCoversVisit').mockRejectedValue(new Error('coverage unverifiable'));
      try {
        const body = await fetchLeaks();
        expect(body.leaks).toEqual([]);
        expect(body.needs_review.map((r) => r.review_reasons)).toEqual(rows.map(() => ['prepay_bill', 'coverage_unchecked']));
      } finally {
        covers.mockRestore();
      }
    });
  });

  test('GET /aging proxies the dashboard outstanding-balances tool', async () => {
    executeDashboardTool.mockResolvedValue({ total_outstanding: 500, aging: { current: 100, days_30: 400, days_60: 0, days_90: 0, over_90: 0 } });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/aging`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(executeDashboardTool).toHaveBeenCalledWith('get_outstanding_balances', { min_amount: 0, list_all: true });
      expect(body.total_outstanding).toBe(500);
    });
  });

  test('GET /aging surfaces tool failures as non-2xx (not a silent $0)', async () => {
    executeDashboardTool.mockResolvedValue({ error: 'db unavailable' });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/billing-recovery/aging`, { headers: { Authorization: 'Bearer admin' } });
      expect(res.status).toBe(502);
    });
  });
});

describe('billing-recovery-bill billVisit (shared with the IB closeout repair)', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  test('an approved amount that no longer matches the in-lock price refuses and mints nothing', async () => {
    const { billVisit } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, estimated_price: '149.00' } });
      return makeQB({ first: null });
    });
    customerOnAutopay.mockResolvedValue(false);
    installTransaction((arg) => {
      if (arg === 'invoices' || arg === 'visit_billing_dispositions') return makeQB({ first: null });
      throw new Error('fall through');
    });
    const result = await billVisit('ss-1', { actorId: 'admin-1', expectedPrice: 129 });
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 409, error: expect.stringMatching(/\$129\.00 → \$149\.00/) }));
    expect(db.transaction).toHaveBeenCalled();
    expect(InvoiceService.createFromService).not.toHaveBeenCalled();
  });
});

describe('billVisit refuseDepositCredit', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  test('passes the refusal to the locked mint and maps its 409 to a refusal', async () => {
    const { billVisit } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: BILLABLE_VISIT });
      return makeQB({ first: null });
    });
    customerOnAutopay.mockResolvedValue(false);
    installTransaction((arg) => {
      if (arg === 'invoices' || arg === 'visit_billing_dispositions') return makeQB({ first: null });
      throw new Error('fall through');
    });
    const refusal = Object.assign(new Error('An estimate deposit credit would apply to this invoice — bill it from Billing Recovery.'), { status: 409 });
    InvoiceService.createFromService.mockRejectedValue(refusal);
    const result = await billVisit('ss-1', { expectedPrice: 129, refuseDepositCredit: true });
    expect(InvoiceService.createFromService).toHaveBeenCalledWith('sr-1', expect.objectContaining({ refuseDepositCredit: true }));
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 409, error: expect.stringMatching(/deposit credit/) }));
  });
});

describe('billVisit fails closed on unverifiable coverage (GH Codex P1)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(false) };
  });

  test('an autopay lookup error refuses instead of reading as "not on autopay"', async () => {
    const { billVisit } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: BILLABLE_VISIT });
      return makeQB({ first: null });
    });
    customerOnAutopay.mockRejectedValue(new Error('payment_methods read failed'));
    installTransaction((arg) => {
      if (arg === 'invoices' || arg === 'visit_billing_dispositions') return makeQB({ first: null });
      throw new Error('fall through');
    });
    const result = await billVisit('ss-1', { expectedPrice: 129 });
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 503, error: expect.stringMatching(/Autopay status could not be verified/) }));
    expect(InvoiceService.createFromService).not.toHaveBeenCalled();
  });

  test('a pre-migration schema skips the billing-mode read instead of erroring inside the transaction', async () => {
    const { assessVisitBillable } = require('../services/billing-recovery-bill');
    db.schema = { hasColumn: jest.fn(async (table, col) => !(table === 'customers' && col === 'billing_mode')), hasTable: jest.fn().mockResolvedValue(false) };
    const customersRead = jest.fn();
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: BILLABLE_VISIT });
      if (arg === 'customers') { customersRead(); return makeQB({ first: null }); }
      return makeQB({ first: null });
    });
    customerOnAutopay.mockResolvedValue(false);
    const assessed = await assessVisitBillable('ss-1');
    expect(customersRead).not.toHaveBeenCalled();
    expect(assessed).toEqual(expect.objectContaining({ ok: true, price: 129, dueDate: '2026-04-14' }));
  });

  // sr.service_date is a Postgres DATE: on the UTC server pg returns it as a
  // JS Date at UTC midnight. Its due date is that same calendar day — read
  // as an ET instant it was the day before the service.
  test('a DATE service_date read back as a Date keeps its own calendar day as the due date', async () => {
    const { assessVisitBillable } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss
      ? makeQB({ first: { ...BILLABLE_VISIT, service_date: new Date(Date.UTC(2026, 3, 14)) } })
      : makeQB({ first: null })));
    customerOnAutopay.mockResolvedValue(false);
    const assessed = await assessVisitBillable('ss-1');
    expect(assessed).toEqual(expect.objectContaining({ ok: true, dueDate: '2026-04-14' }));
  });

  test('a caller-pinned service record narrows the visit read to that record', async () => {
    const { assessVisitBillable } = require('../services/billing-recovery-bill');
    const qb = makeQB({ first: BILLABLE_VISIT });
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? qb : makeQB({ first: null })));
    customerOnAutopay.mockResolvedValue(false);
    await assessVisitBillable('ss-1', { serviceRecordId: 'sr-1' });
    expect(qb.where).toHaveBeenCalledWith('sr.id', 'sr-1');
  });
});

describe('billVisit — canonical payer, visit status, card hold (GH Codex r2)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(false) };
    customerOnAutopay.mockResolvedValue(false);
  });

  test('payer ownership is the canonical resolver (a deactivated payer resolves self-pay and bills); an unreadable payer refuses', async () => {
    const { assessVisitBillable } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? makeQB({ first: BILLABLE_VISIT }) : makeQB({ first: null })));
    PayerService.resolveForInvoice.mockResolvedValueOnce({ payerId: null });
    await expect(assessVisitBillable('ss-1')).resolves.toEqual(expect.objectContaining({ ok: true }));
    expect(PayerService.resolveForInvoice).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'cust-1', scheduledServiceId: 'ss-1', throwOnError: true }));
    PayerService.resolveForInvoice.mockRejectedValueOnce(new Error('payers read failed'));
    await expect(assessVisitBillable('ss-1')).resolves.toEqual(expect.objectContaining({ ok: false, status: 503 }));
  });

  test('requireCompletedVisit refuses a completed record on a visit that is no longer completed', async () => {
    const { assessVisitBillable } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? makeQB({ first: { ...BILLABLE_VISIT, ss_status: 'cancelled' } }) : makeQB({ first: null })));
    await expect(assessVisitBillable('ss-1', { requireCompletedVisit: true }))
      .resolves.toEqual(expect.objectContaining({ ok: false, status: 409, error: expect.stringMatching(/cancelled/) }));
    // The Bill button (no flag) keeps its existing behavior.
    await expect(assessVisitBillable('ss-1')).resolves.toEqual(expect.objectContaining({ ok: true }));
  });

  test('refuseLiveCardHold refuses under the lock and mints nothing', async () => {
    const { billVisit } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: { ...BILLABLE_VISIT, ss_status: 'completed' } });
      if (arg === 'estimate_card_holds') return makeQB({ first: { id: 'hold-1', status: 'held' } });
      return makeQB({ first: null });
    });
    installTransaction((arg) => {
      if (arg === 'invoices' || arg === 'visit_billing_dispositions') return makeQB({ first: null });
      throw new Error('fall through');
    });
    const result = await billVisit('ss-1', { expectedPrice: 129, requireCompletedVisit: true, refuseLiveCardHold: true });
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 409, error: expect.stringMatching(/card hold/) }));
    expect(InvoiceService.createFromService).not.toHaveBeenCalled();
  });
});

describe('previewBillVisit / expectedTotal (exact total on the IB card)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(false) };
    customerOnAutopay.mockResolvedValue(false);
  });

  function installNested(dispositionQB) {
    // Outer preview transaction → billVisit's own (nested) transaction.
    db.transaction = jest.fn(async (cb) => {
      const trx = (arg) => {
        if (arg === 'invoices') return makeQB({ first: null });
        if (arg === 'visit_billing_dispositions') return dispositionQB;
        return db(arg);
      };
      trx.raw = jest.fn((sql) => (typeof sql === 'string' ? sql : Promise.resolve()));
      trx.schema = db.schema;
      trx.transaction = (inner) => inner(trx);
      return cb(trx);
    });
  }

  test('previewBillVisit runs the real mint and always rolls it back, reporting the exact total', async () => {
    const { previewBillVisit } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? makeQB({ first: { ...BILLABLE_VISIT, ss_status: 'completed' } }) : makeQB({ first: null })));
    const dispositionQB = makeQB({ first: null });
    installNested(dispositionQB);
    InvoiceService.createFromService.mockResolvedValue({ customer_id: 'cust-1', id: 'inv-p', total: '138.03', subtotal: '129.00', discount_amount: '0', tax_amount: '9.03' });
    let rolledBack = false;
    const outer = db.transaction;
    db.transaction = jest.fn(async (cb) => {
      try { return await outer(cb); } catch (err) { rolledBack = true; throw err; }
    });
    const preview = await previewBillVisit('ss-1', { expectedPrice: 129 });
    expect(preview).toEqual({ ok: true, total: 138.03, subtotal: 129, discountAmount: 0, taxAmount: 9.03, dueDate: '2026-04-14' });
    expect(rolledBack).toBe(true); // the outer transaction threw its rollback sentinel
    expect(InvoiceService.createFromService).toHaveBeenCalledWith('sr-1', expect.objectContaining({ database: expect.anything() }));
  });

  test('billVisit refuses (and rolls back) when the minted total differs from the approved total', async () => {
    const { billVisit } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? makeQB({ first: BILLABLE_VISIT }) : makeQB({ first: null })));
    const dispositionQB = makeQB({ first: null });
    installTransaction((arg) => {
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error('fall through');
    });
    InvoiceService.createFromService.mockResolvedValue({ customer_id: 'cust-1', id: 'inv-x', total: '140.00' });
    const result = await billVisit('ss-1', { expectedPrice: 129, expectedTotal: 138.03 });
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 409, error: expect.stringMatching(/\$138\.03 → \$140\.00/) }));
    expect(dispositionQB.insert).not.toHaveBeenCalled();
  });
});

describe('billVisit pins self-pay through the mint (GH Codex r3)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(false) };
    customerOnAutopay.mockResolvedValue(false);
  });

  test('an invoice that comes out payer-billed (Bill-To assigned mid-mint) refuses and records no disposition', async () => {
    const { billVisit } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? makeQB({ first: BILLABLE_VISIT }) : makeQB({ first: null })));
    const dispositionQB = makeQB({ first: null });
    installTransaction((arg) => {
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error('fall through');
    });
    InvoiceService.createFromService.mockResolvedValue({ customer_id: 'cust-1', id: 'inv-p', total: '129.00', payer_id: 'payer-1' });
    const result = await billVisit('ss-1', { expectedPrice: 129 });
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 409, error: expect.stringMatching(/third-party billed/) }));
    expect(dispositionQB.insert).not.toHaveBeenCalled();
  });

  test('the completion record join requires the visit\'s own customer', async () => {
    const { assessVisitBillable } = require('../services/billing-recovery-bill');
    const qb = makeQB({ first: BILLABLE_VISIT });
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? qb : makeQB({ first: null })));
    await assessVisitBillable('ss-1');
    const [, joinFn] = qb.leftJoin.mock.calls[0];
    const on = jest.fn(() => ({ andOn: andOnSpy }));
    const andOnSpy = jest.fn();
    joinFn.call({ on });
    expect(on).toHaveBeenCalledWith('sr.scheduled_service_id', '=', 'ss.id');
    expect(andOnSpy).toHaveBeenCalledWith('sr.customer_id', '=', 'ss.customer_id');
  });
});

describe('billVisit — customer pinned through the mint; Auto Pay serialized (GH Codex r4)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(false) };
    customerOnAutopay.mockResolvedValue(false);
  });

  test('an invoice minted for a different customer (merge mid-mint) refuses and records no disposition', async () => {
    const { billVisit } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? makeQB({ first: BILLABLE_VISIT }) : makeQB({ first: null })));
    const dispositionQB = makeQB({ first: null });
    installTransaction((arg) => {
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error('fall through');
    });
    InvoiceService.createFromService.mockResolvedValue({ id: 'inv-m', total: '129.00', customer_id: 'cust-OTHER' });
    const result = await billVisit('ss-1', { expectedPrice: 129 });
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 409, error: expect.stringMatching(/changed customers/) }));
    expect(dispositionQB.insert).not.toHaveBeenCalled();
  });

  test('the customer row is locked (FOR UPDATE) after the mint lock and before the coverage assessment', async () => {
    const { billVisit } = require('../services/billing-recovery-bill');
    const order = [];
    const customerLockQB = makeQB({ first: { id: 'cust-1' } });
    customerLockQB.forUpdate = jest.fn(() => { order.push('customer_lock'); return customerLockQB; });
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? makeQB({ first: BILLABLE_VISIT }) : makeQB({ first: null })));
    customerOnAutopay.mockImplementation(async () => { order.push('autopay_check'); return false; });
    installTransaction((arg) => {
      if (arg === 'scheduled_services') return makeQB({ first: { customer_id: 'cust-1' } });
      if (arg === 'customers') return customerLockQB;
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return makeQB({ first: null });
      throw new Error('fall through');
    });
    InvoiceService.createFromService.mockResolvedValue({ id: 'inv-1', total: '129.00', customer_id: 'cust-1' });
    await billVisit('ss-1', { expectedPrice: 129 });
    expect(order.indexOf('customer_lock')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('customer_lock')).toBeLessThan(order.indexOf('autopay_check'));
  });
});

describe('billVisit — owner re-checked after the lock; breakdown pinned (GH Codex r5)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(false) };
    customerOnAutopay.mockResolvedValue(false);
  });

  test('a merge between the owner read and the lock refuses (the locked row is not the current owner)', async () => {
    const { billVisit } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? makeQB({ first: BILLABLE_VISIT }) : makeQB({ first: null })));
    installTransaction((arg) => {
      if (arg === 'scheduled_services') return makeQB({ first: { customer_id: 'cust-OLD' } });
      if (arg === 'customers') return makeQB({ first: { id: 'cust-OLD' } });
      throw new Error('fall through');
    });
    const result = await billVisit('ss-1', { expectedPrice: 129 });
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 409, error: expect.stringMatching(/changed customers/) }));
    expect(InvoiceService.createFromService).not.toHaveBeenCalled();
  });

  test('a different subtotal/discount/tax split at the same total refuses and records no disposition', async () => {
    const { billVisit } = require('../services/billing-recovery-bill');
    db.mockImplementation((arg) => (typeof arg === 'object' && arg.ss ? makeQB({ first: BILLABLE_VISIT }) : makeQB({ first: null })));
    const dispositionQB = makeQB({ first: null });
    installTransaction((arg) => {
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error('fall through');
    });
    InvoiceService.createFromService.mockResolvedValue({ id: 'inv-b', customer_id: 'cust-1', total: '138.03', subtotal: '140.00', discount_amount: '11.00', tax_amount: '9.03' });
    const result = await billVisit('ss-1', { expectedPrice: 129, expectedTotal: 138.03, expectedBreakdown: { subtotal: 129, discount: 0, tax: 9.03 } });
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 409, error: expect.stringMatching(/line items, discounts or tax changed/) }));
    expect(dispositionQB.insert).not.toHaveBeenCalled();
  });
});

describe('B-44: PAF/prepay exclusion on listUninvoicedLeaks and prepay guard on POST /dismiss', () => {
  const AnnualPrepayRenewals = require('../services/annual-prepay-renewals');

  beforeEach(() => {
    jest.clearAllMocks();
    db.schema = { hasColumn: jest.fn().mockResolvedValue(true), hasTable: jest.fn().mockResolvedValue(true) };
    customerOnAutopay.mockResolvedValue(false);
  });

  test('listUninvoicedLeaks passes real id + paf_held_term_id + recurring_parent_id + property_id to annualPrepayCoversVisit and excludes covered PAF visits', async () => {
    const pafRow = {
      ...BILLABLE_VISIT,
      id: 'ss-paf-1',
      scheduled_service_id: 'ss-paf-1',
      paf_held_term_id: 'term-paf-1',
      recurring_parent_id: 'ss-root-1',
      property_id: 'prop-1',
      billing_mode: 'per_application',
      service_date: '2026-04-14',
      scheduled_date: '2026-04-14',
    };
    const uncoveredRow = {
      ...BILLABLE_VISIT,
      id: 'ss-open-2',
      scheduled_service_id: 'ss-open-2',
      paf_held_term_id: null,
      recurring_parent_id: null,
      property_id: 'prop-1',
      billing_mode: 'per_application',
      service_date: '2026-04-14',
      scheduled_date: '2026-04-14',
    };
    db.mockImplementation((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ rows: [pafRow, uncoveredRow] });
      return makeQB({ rows: [] });
    });
    const coversSpy = jest.spyOn(AnnualPrepayRenewals, 'annualPrepayCoversVisit')
      .mockImplementation(async (visit) => Boolean(visit.id === 'ss-paf-1' && visit.paf_held_term_id === 'term-paf-1'));
    try {
      const out = await router.listUninvoicedLeaks({ from: '2026-04-01', to: '2026-04-30' });
      expect(coversSpy).toHaveBeenCalledWith(expect.objectContaining({
        id: 'ss-paf-1',
        paf_held_term_id: 'term-paf-1',
        recurring_parent_id: 'ss-root-1',
        property_id: 'prop-1',
      }), db, { throwOnError: true });
      const allIds = [...out.leaks, ...out.needs_review].map((l) => l.scheduled_service_id);
      expect(allIds).toEqual(['ss-open-2']);
    } finally {
      coversSpy.mockRestore();
    }
  });

  test('POST /dismiss refuses (409) a visit covered by annual prepay / PAF and records no disposition', async () => {
    const dispositionQB = makeQB({ first: null });
    const coveredVisit = {
      id: 'ss-paf-1',
      customer_id: 'cust-1',
      completed_at: '2026-04-14T15:00:00Z',
      service_type: 'Quarterly Pest Control',
      scheduled_date: '2026-04-14',
      paf_held_term_id: 'term-paf-1',
      prepaid_amount: 0,
      prepaid_method: null,
      annual_prepay_term_id: null,
      recurring_parent_id: null,
      property_id: 'prop-1',
      service_record_id: 'sr-1',
    };
    installTransaction((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: coveredVisit });
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error('fall through');
    });
    const coversSpy = jest.spyOn(AnnualPrepayRenewals, 'annualPrepayCoversVisit').mockResolvedValue(true);
    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-paf-1/dismiss`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'test dismiss' }),
        });
        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.error).toMatch(/annual prepay/i);
        expect(dispositionQB.insert).not.toHaveBeenCalled();
      });
    } finally {
      coversSpy.mockRestore();
    }
  });

  test('POST /dismiss refuses (409) an out-of-band prepaid visit (prepaid_amount > 0) and records no disposition', async () => {
    const dispositionQB = makeQB({ first: null });
    const prepaidVisit = {
      id: 'ss-cash-1',
      customer_id: 'cust-1',
      completed_at: '2026-04-14T15:00:00Z',
      service_type: 'Quarterly Pest Control',
      scheduled_date: '2026-04-14',
      paf_held_term_id: null,
      prepaid_amount: '129.00',
      prepaid_method: 'cash',
      annual_prepay_term_id: null,
      recurring_parent_id: null,
      property_id: 'prop-1',
      service_record_id: 'sr-1',
    };
    installTransaction((arg) => {
      if (typeof arg === 'object' && arg.ss) return makeQB({ first: prepaidVisit });
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error('fall through');
    });
    const coversSpy = jest.spyOn(AnnualPrepayRenewals, 'annualPrepayCoversVisit').mockResolvedValue(false);
    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-cash-1/dismiss`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'test dismiss' }),
        });
        expect(res.status).toBe(409);
        expect(dispositionQB.insert).not.toHaveBeenCalled();
      });
    } finally {
      coversSpy.mockRestore();
    }
  });

  test('POST /dismiss fails closed (503) if annualPrepayCoversVisit throws', async () => {
    const dispositionQB = makeQB({ first: null });
    installTransaction((arg) => {
      if (typeof arg === 'object' && arg.ss) {
        return makeQB({ first: { id: 'ss-err', customer_id: 'cust-1', completed_at: '2026-04-14T15:00:00Z', service_type: 'Quarterly Pest Control', scheduled_date: '2026-04-14', prepaid_amount: 0 } });
      }
      if (arg === 'invoices') return makeQB({ first: null });
      if (arg === 'visit_billing_dispositions') return dispositionQB;
      throw new Error('fall through');
    });
    const coversSpy = jest.spyOn(AnnualPrepayRenewals, 'annualPrepayCoversVisit').mockRejectedValue(new Error('db timeout'));
    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/billing-recovery/ss-err/dismiss`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'test dismiss' }),
        });
        expect(res.status).toBe(503);
        expect(dispositionQB.insert).not.toHaveBeenCalled();
      });
    } finally {
      coversSpy.mockRestore();
    }
  });
});
