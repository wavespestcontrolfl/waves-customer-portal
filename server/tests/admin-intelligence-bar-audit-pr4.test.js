/**
 * Track 1 Audit PR 4 — Route-level tests for server/routes/admin-intelligence-bar.js:
 *  - P2-5: SYSTEM_PROMPT send_invoice channel guidance follows GATE_IB_INVOICE_EMAIL
 *  - P2-6: resolveReplyViaSmsRecipient filters deleted_at on email customer_id & from_address lookups
 *  - P2-7: Dedicated per-actor rate limiter (tighter for tech, generous for admin)
 *          and per-actor in-flight concurrency cap with finally release
 *  - P2-10: void_invoice and resend_receipt canonicalize invoice_number -> invoice_id on proposal
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.ANTHROPIC_API_KEY = 'test-key';

const mockMessagesCreate = jest.fn();
const mockCreatePendingAction = jest.fn();
const mockExecuteVoidInvoiceTool = jest.fn();
const mockExecuteReceiptResendTool = jest.fn();
const mockReplyViaSmsProposalRefusal = jest.fn(async () => null);

jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({
  messages: { create: (...args) => mockMessagesCreate(...args) },
})));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/intelligence-bar/circuit-breaker', () => ({
  getBreaker: jest.fn(() => ({
    isTripped: jest.fn(() => false), fastFailResult: jest.fn(), recordFailure: jest.fn(), recordSuccess: jest.fn(),
  })),
}));
jest.mock('../services/intelligence-bar/tool-events', () => ({ recordToolEvent: jest.fn() }));
jest.mock('../config/models', () => ({ FLAGSHIP: 'test-model', anthropicThinkingAlwaysOn: () => false }));
jest.mock('../services/intelligence-bar/pending-actions', () => ({
  ...jest.requireActual('../services/intelligence-bar/pending-actions'),
  createPendingAction: (...args) => mockCreatePendingAction(...args),
  claimForConfirm: jest.fn(),
  cancelPendingAction: jest.fn(),
  recordResult: jest.fn(),
  attachThread: jest.fn(),
  getActionReceipt: jest.fn(async () => null),
}));
jest.mock('../services/intelligence-bar/tools', () => ({
  TOOLS: [], executeTool: jest.fn(), resolveTechnicianByName: jest.fn(), resolveActiveTechnicianById: jest.fn(),
}));
jest.mock('../services/intelligence-bar/schedule-tools', () => ({ SCHEDULE_TOOLS: [], executeScheduleTool: jest.fn() }));
jest.mock('../services/intelligence-bar/dashboard-tools', () => ({ DASHBOARD_TOOLS: [], executeDashboardTool: jest.fn() }));
jest.mock('../services/intelligence-bar/seo-tools', () => ({ SEO_TOOLS: [], executeSeoTool: jest.fn() }));
jest.mock('../services/intelligence-bar/procurement-tools', () => ({ PROCUREMENT_TOOLS: [], executeProcurementTool: jest.fn() }));
jest.mock('../services/intelligence-bar/revenue-tools', () => ({ REVENUE_TOOLS: [], executeRevenueTool: jest.fn() }));
jest.mock('../services/intelligence-bar/tech-tools', () => ({ TECH_TOOLS: [], executeTechTool: jest.fn() }));
jest.mock('../services/intelligence-bar/review-tools', () => ({ REVIEW_TOOLS: [], executeReviewTool: jest.fn() }));
jest.mock('../services/intelligence-bar/comms-tools', () => ({
  COMMS_TOOLS: [], COMMS_READ_TOOLS: [], executeCommsTool: jest.fn(), resolveCustomer: jest.fn(), sendSmsProposalRefusal: jest.fn(async () => null),
}));
jest.mock('../services/intelligence-bar/tax-tools', () => ({ TAX_TOOLS: [], executeTaxTool: jest.fn() }));
jest.mock('../services/intelligence-bar/leads-tools', () => ({
  LEADS_TOOLS: [], executeLeadsTool: jest.fn(), resolveLeadForUpdate: jest.fn(), previewBulkLeadUpdate: jest.fn(), BULK_LEAD_UPDATE_CAP: 500,
}));
jest.mock('../services/intelligence-bar/email-tools', () => ({
  EMAIL_TOOLS: [{
    name: 'reply_via_sms',
    description: 'test',
    input_schema: { type: 'object', properties: { email_id: { type: 'string' }, message: { type: 'string' } }, required: ['message'] },
  }],
  EMAIL_SHARED_TOOLS: [],
  executeEmailTool: jest.fn(),
  sendEmailReplyProposalRefusal: jest.fn(async () => null),
  replyViaSmsProposalRefusal: (...args) => mockReplyViaSmsProposalRefusal(...args),
}));
jest.mock('../services/intelligence-bar/estimate-tools', () => ({ ESTIMATE_TOOLS: [], executeEstimateTool: jest.fn() }));
jest.mock('../services/intelligence-bar/banking-tools', () => ({
  BANKING_TOOLS: [], BANKING_QUERY_TOOLS: [], executeBankingTool: jest.fn(),
}));
jest.mock('../services/intelligence-bar/void-invoice-tools', () => ({
  VOID_INVOICE_TOOLS: [{
    name: 'void_invoice',
    description: 'Void an existing invoice',
    input_schema: { type: 'object', properties: { invoice_id: { type: 'string' }, invoice_number: { type: 'string' } } },
    _sideEffects: true,
  }],
  executeVoidInvoiceTool: (...args) => mockExecuteVoidInvoiceTool(...args),
  voidInvoiceLive: () => true,
  cardLines: () => [{ kind: 'billing', text: 'Void WPC-2099-0001' }],
}));
jest.mock('../services/intelligence-bar/tasks', () => ({
  ...jest.requireActual('../services/intelligence-bar/tasks'),
  begin: jest.fn(async () => ({
    task: { id: 'task-pr4', runner_token: 'runner-1', session_id: 'sess-1', request_key: 'req-1', request: {} },
    created: true,
    replayed: false,
  })),
  checkpoint: jest.fn(async () => undefined),
  get: jest.fn(async () => ({ id: 'task-pr4', state: 'awaiting_approval', response: { response: 'ok', pendingActions: [] } })),
  snapshot: jest.fn(async () => ({ taskId: 'task-pr4', taskState: 'awaiting_approval', response: 'ok', pendingActions: [] })),
  recordToolRun: jest.fn(async () => undefined),
}));
jest.mock('../services/intelligence-bar/receipt-resend-tools', () => ({
  RECEIPT_RESEND_TOOLS: [{
    name: 'resend_receipt',
    description: 'test',
    input_schema: { type: 'object', properties: { invoice_id: { type: 'string' }, invoice_number: { type: 'string' } } },
    _sideEffects: true,
  }],
  executeReceiptResendTool: (...args) => mockExecuteReceiptResendTool(...args),
  receiptResendLive: () => true,
  cardLines: () => [{ kind: 'billing', text: 'Resend receipt WPC-2099-0001' }],
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const users = {
      admin: { id: 'admin-pr4', role: 'admin', email: 'contact@wavespestcontrol.com' },
      tech: { id: 'tech-pr4', role: 'technician', email: 'tech@wavespestcontrol.com' },
    };
    const user = users[token];
    if (!user) return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = user;
    req.technicianId = user.id;
    req.techRole = user.role;
    return next();
  },
  requireTechOrAdmin: (req, res, next) => next(),
}));

const express = require('express');
const db = require('../models/db');
const intelligenceRouter = require('../routes/admin-intelligence-bar');

const INV_ID = '11111111-2222-4333-8444-555555555555';
const CUST_LIVE_ID = '22222222-2222-4333-8444-555555555555';
const CUST_DELETED_ID = '33333333-2222-4333-8444-555555555555';
const EMAIL_ID = '44444444-2222-4333-8444-555555555555';

let dbCalls;

function installDb({ emails = [], customers = [], invoices = [] } = {}) {
  dbCalls = [];
  const colVal = (row, k) => row[String(k).includes('.') ? String(k).split('.').pop() : k];
  const likeMatch = (val, pat) => {
    const needle = String(pat || '').replace(/^%|%$/g, '').toLowerCase();
    return String(val || '').toLowerCase().includes(needle);
  };
  const matches = (rows, rec, filterDeleted) => rows.filter((row) => {
    if (filterDeleted && row.deleted_at) return false;
    const whereOk = rec.where.every((args) => {
      if (typeof args[0] === 'object') return Object.entries(args[0]).every(([ok, ov]) => colVal(row, ok) === ov);
      if (args.length === 3 && args[1] === '=') return colVal(row, args[0]) === args[2];
      if (args.length === 2) return colVal(row, args[0]) === args[1];
      return true;
    });
    const inOk = rec.whereIn.every(([k, vals]) => vals.includes(colVal(row, k)));
    const likeOk = !rec.ilikes.length || rec.ilikes.some(([k, pat]) => likeMatch(colVal(row, k), pat));
    return whereOk && inOk && likeOk;
  });
  db.raw = jest.fn((sql) => ({ sql }));
  db.fn = { now: () => new Date() };
  db.mockImplementation((table) => {
    const rec = { table: String(table).split(' ')[0], where: [], whereIn: [], whereNull: [], ilikes: [] };
    dbCalls.push(rec);
    const resolveRows = () => {
      if (rec.table === 'emails') return matches(emails, rec, false);
      if (rec.table === 'invoices') return matches(invoices, rec, false);
      if (rec.table === 'customers') return matches(customers, rec, rec.whereNull.includes('deleted_at'));
      return [];
    };
    const chain = {
      where: jest.fn((...args) => {
        if (typeof args[0] === 'function') { args[0](chain); return chain; }
        rec.where.push(args);
        return chain;
      }),
      whereNull: jest.fn((col) => { rec.whereNull.push(col); return chain; }),
      whereIn: jest.fn((col, vals) => { rec.whereIn.push([col, vals]); return chain; }),
      whereRaw: jest.fn(() => chain),
      whereILike: jest.fn((col, pat) => { rec.ilikes.push([col, pat]); return chain; }),
      orWhere: jest.fn(() => chain),
      orWhereILike: jest.fn((col, pat) => { rec.ilikes.push([col, pat]); return chain; }),
      leftJoin: jest.fn(() => chain),
      join: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      clone: jest.fn(() => chain),
      select: jest.fn(() => chain),
      insert: jest.fn(async () => []),
      first: jest.fn(async () => resolveRows()[0] || null),
      then: (resolve, reject) => Promise.resolve(resolveRows()).then(resolve, reject),
    };
    return chain;
  });
}

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/admin/intelligence-bar', intelligenceRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  try { return await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

async function postQuery(baseUrl, body, token = 'admin') {
  const res = await fetch(`${baseUrl}/admin/intelligence-bar/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

beforeEach(async () => {
  jest.clearAllMocks();
  mockMessagesCreate.mockReset();
  mockExecuteVoidInvoiceTool.mockReset();
  mockExecuteReceiptResendTool.mockReset();
  delete process.env.GATE_IB_INVOICE_EMAIL;
  delete process.env.GATE_IB_INVOICE_ACTIONS;
  delete process.env.GATE_IB_VOID_INVOICE;
  delete process.env.GATE_IB_PLATFORM;
  delete process.env.IB_QUERY_RATE_LIMIT_TEST;
  await intelligenceRouter._ibQueryLimiterStore?.resetAll?.();
  installDb();
  mockCreatePendingAction.mockImplementation(async (row) => ({
    id: '99999999-1111-4111-8111-111111111111',
    tool_name: row.toolName,
    params: row.params,
    status: 'pending',
    summary: row.summary || 'summary',
    expires_at: new Date(Date.now() + 600000).toISOString(),
  }));
});

afterEach(() => {
  delete process.env.GATE_IB_INVOICE_EMAIL;
  delete process.env.GATE_IB_INVOICE_ACTIONS;
  delete process.env.GATE_IB_VOID_INVOICE;
  delete process.env.GATE_IB_PLATFORM;
  delete process.env.IB_QUERY_RATE_LIMIT_TEST;
});

describe('P2-5: SYSTEM_PROMPT send_invoice guidance follows GATE_IB_INVOICE_EMAIL', () => {
  test('says text-only (no email) when GATE_IB_INVOICE_EMAIL is off or GATE_IB_INVOICE_ACTIONS is off', async () => {
    mockMessagesCreate.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    await withServer(async (baseUrl) => {
      const { status } = await postQuery(baseUrl, { prompt: 'hello', context: 'revenue' });
      expect(status).toBe(200);
      const system = mockMessagesCreate.mock.calls[0][0].system;
      const sysText = Array.isArray(system) ? system.map((b) => b.text).join('\n') : String(system);
      expect(sysText).toContain('send_invoice (when it is in your tools) acts only on an EXISTING invoice — it texts the customer one pay-link text (no email).');

      process.env.GATE_IB_INVOICE_EMAIL = 'true';
      const r2 = await postQuery(baseUrl, { prompt: 'hello2', context: 'revenue' });
      expect(r2.status).toBe(200);
      const sys2 = mockMessagesCreate.mock.calls[1][0].system;
      const sys2Text = Array.isArray(sys2) ? sys2.map((b) => b.text).join('\n') : String(sys2);
      expect(sys2Text).toContain('it texts the customer one pay-link text (no email)');
    });
  });

  test('every request carries the plain-answer rules: no made-up reason, normal dates, no ID numbers', async () => {
    mockMessagesCreate.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    await withServer(async (baseUrl) => {
      expect((await postQuery(baseUrl, { prompt: 'hello', context: 'revenue' })).status).toBe(200);
      const text = JSON.stringify(mockMessagesCreate.mock.calls[0][0].system);
      expect(text).toContain('Never guess a reason and never make one up.');
      expect(text).toContain('Never write 2027-01-20 or 14:00.');
      expect(text).toContain('Never show record ID numbers');
    });
  });

  test('describes both text and email with optional CC when GATE_IB_INVOICE_EMAIL=true and GATE_IB_INVOICE_ACTIONS=true', async () => {
    process.env.GATE_IB_INVOICE_ACTIONS = 'true';
    process.env.GATE_IB_INVOICE_EMAIL = 'true';
    mockMessagesCreate.mockResolvedValueOnce({ content: [{ type: 'text', text: 'ok' }] });
    await withServer(async (baseUrl) => {
      const { status } = await postQuery(baseUrl, { prompt: 'hello', context: 'revenue' });
      expect(status).toBe(200);
      const system = mockMessagesCreate.mock.calls[0][0].system;
      const sysText = Array.isArray(system) ? system.map((b) => b.text).join('\n') : String(system);
      expect(sysText).toContain('OR email the invoice with PDF and pay link (channel "email", with optional single cc_email)');
      expect(sysText).not.toContain('(no email)');
    });
  });
});

describe('P2-6: resolveReplyViaSmsRecipient excludes soft-deleted customers', () => {
  test('skips soft-deleted attributed customer and soft-deleted email duplicate, pinning only the live customer', async () => {
    installDb({
      emails: [{ id: EMAIL_ID, customer_id: CUST_DELETED_ID, from_address: 'synthetic@example.invalid' }],
      customers: [
        { id: CUST_DELETED_ID, first_name: 'Deleted', last_name: 'Dup', email: 'synthetic@example.invalid', phone: '+15550100001', deleted_at: new Date('2026-01-01T00:00:00Z') },
        { id: CUST_LIVE_ID, first_name: 'Live', last_name: 'Record', email: 'synthetic@example.invalid', phone: '+15550100002', deleted_at: null },
      ],
    });
    mockMessagesCreate
      .mockResolvedValueOnce({
        content: [{ type: 'tool_use', id: 'tu1', name: 'reply_via_sms', input: { email_id: EMAIL_ID, message: 'Checking in!' } }],
      })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'Ready to confirm.' }] });

    await withServer(async (baseUrl) => {
      const { status } = await postQuery(baseUrl, { prompt: 'text them back', context: 'comms' });
      expect(status).toBe(200);
      const custCalls = dbCalls.filter((c) => c.table === 'customers');
      expect(custCalls.length).toBeGreaterThanOrEqual(2);
      expect(custCalls.every((c) => c.whereNull.includes('deleted_at'))).toBe(true);
      expect(mockCreatePendingAction).toHaveBeenCalledTimes(1);
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params.customer_id).toBe(CUST_LIVE_ID);
      expect(stored.params._pinned_phone).toBe('+15550100002');
    });
  });
});

describe('P2-7: POST /query rate limit and per-actor concurrency cap', () => {
  test('enforces tighter per-actor rate limit for technicians than admins', async () => {
    process.env.IB_QUERY_RATE_LIMIT_TEST = 'true';
    mockMessagesCreate.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const { IB_QUERY_LIMIT_TECH } = intelligenceRouter._ibQueryLimits;

    await withServer(async (baseUrl) => {
      for (let i = 0; i < IB_QUERY_LIMIT_TECH; i += 1) {
        const { status } = await postQuery(baseUrl, { prompt: `q-${i}`, context: 'tech' }, 'tech');
        expect(status).toBe(200);
      }
      const blocked = await postQuery(baseUrl, { prompt: 'over-limit', context: 'tech' }, 'tech');
      expect(blocked.status).toBe(429);
      expect(blocked.body.code).toBe('ib_rate_limited');

      // Admin actor has its own generous budget and is unaffected by the tech hitting 429.
      for (let i = 0; i < IB_QUERY_LIMIT_TECH + 1; i += 1) {
        const { status } = await postQuery(baseUrl, { prompt: `admin-${i}`, context: 'dashboard' }, 'admin');
        expect(status).toBe(200);
      }
    });
  });

  test('enforces per-actor in-flight concurrency cap and releases slots cleanly on completion and error', async () => {
    const { IB_QUERY_MAX_CONCURRENT_TECH, IB_QUERY_MAX_CONCURRENT_ADMIN } = intelligenceRouter._ibQueryLimits;
    const resolvers = [];
    mockMessagesCreate.mockImplementation(() => new Promise((resolve, reject) => resolvers.push({ resolve, reject })));
    // Every slot is taken once each question has reached the model. A fixed wait let the overflow question in first.
    const allAsking = async (n) => { while (resolvers.length < n) await new Promise((r) => setTimeout(r, 5)); };

    await withServer(async (baseUrl) => {
      // Fill tech concurrency cap (2), 3rd returns 429 immediately.
      const techInFlight = Array.from({ length: IB_QUERY_MAX_CONCURRENT_TECH }, (_, i) => (
        postQuery(baseUrl, { prompt: `tech-c-${i}`, context: 'tech' }, 'tech')
      ));
      await allAsking(IB_QUERY_MAX_CONCURRENT_TECH);
      const techOver = await postQuery(baseUrl, { prompt: 'tech-overflow', context: 'tech' }, 'tech');
      expect(techOver.status).toBe(429);
      expect(techOver.body.code).toBe('ib_concurrency_limit');

      // One resolves normally, one rejects — BOTH must release their slot in finally.
      resolvers.shift().resolve({ content: [{ type: 'text', text: 'done' }] });
      resolvers.shift().reject(new Error('Synthetic upstream failure'));
      const settledTech = await Promise.all(techInFlight);
      expect(settledTech[0].status).toBe(200);

      // Next tech query succeeds now that slots were released.
      mockMessagesCreate.mockResolvedValueOnce({ content: [{ type: 'text', text: 'recovered' }] });
      const techAfter = await postQuery(baseUrl, { prompt: 'after-release', context: 'tech' }, 'tech');
      expect(techAfter.status).toBe(200);

      // Admin concurrency cap allows IB_QUERY_MAX_CONCURRENT_ADMIN (3) and rejects the 4th.
      mockMessagesCreate.mockImplementation(() => new Promise((resolve) => resolvers.push({ resolve })));
      const adminInFlight = Array.from({ length: IB_QUERY_MAX_CONCURRENT_ADMIN }, (_, i) => (
        postQuery(baseUrl, { prompt: `admin-c-${i}`, context: 'dashboard' }, 'admin')
      ));
      await allAsking(IB_QUERY_MAX_CONCURRENT_ADMIN);
      const adminOver = await postQuery(baseUrl, { prompt: 'admin-overflow', context: 'dashboard' }, 'admin');
      expect(adminOver.status).toBe(429);
      expect(adminOver.body.code).toBe('ib_concurrency_limit');

      while (resolvers.length) resolvers.shift().resolve({ content: [{ type: 'text', text: 'ok' }] });
      const settledAdmin = await Promise.all(adminInFlight);
      expect(settledAdmin.every((r) => r.status === 200)).toBe(true);
    });
  });
});

describe('P2-10: void_invoice and resend_receipt canonicalize invoice_number -> invoice_id', () => {
  test('void_invoice replaces invoice_number with resolved preview.invoice_id in stored pending params', async () => {
    process.env.GATE_IB_PLATFORM = 'true';
    process.env.GATE_IB_VOID_INVOICE = 'true';
    installDb({
      customers: [{ id: CUST_LIVE_ID, first_name: 'Live', last_name: 'Record', deleted_at: null }],
      invoices: [{ id: INV_ID, invoice_number: 'WPC-2099-0001', customer_id: CUST_LIVE_ID }],
    });
    mockExecuteVoidInvoiceTool.mockResolvedValueOnce({
      preview: true,
      tool: 'void_invoice',
      invoice_id: INV_ID,
      invoice_number: 'WPC-2099-0001',
      customer_id: CUST_LIVE_ID,
      customer_name: 'Live Record',
      status: 'sent',
      amount: '$129.00',
      effects: [],
      _version: { digest: 'v1' },
    });
    mockMessagesCreate
      .mockResolvedValueOnce({
        content: [{ type: 'tool_use', id: 'tu-disc', name: 'discover_capabilities', input: { query: 'void_invoice' } }],
      })
      .mockResolvedValueOnce({
        content: [{ type: 'tool_use', id: 'tu-void', name: 'void_invoice', input: { invoice_number: 'WPC-2099-0001' } }],
      })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'Confirm void.' }] });

    await withServer(async (baseUrl) => {
      const { status, body } = await postQuery(baseUrl, {
        prompt: 'void this invoice',
        context: 'revenue',
        pageData: { route: '/admin/invoices', search: `?customerId=${CUST_LIVE_ID}&invoiceId=${INV_ID}`, invoice_id: INV_ID, customer_id: CUST_LIVE_ID },
      });
      expect({ status, error: body?.error }).toEqual({ status: 200, error: undefined });
      expect(mockCreatePendingAction).toHaveBeenCalledTimes(1);
      const { params } = mockCreatePendingAction.mock.calls[0][0];
      expect(params.invoice_id).toBe(INV_ID);
      expect(params.invoice_number).toBeUndefined();
    });
  });

  test('resend_receipt replaces invoice_number with resolved preview.invoice_id in stored pending params', async () => {
    mockExecuteReceiptResendTool.mockResolvedValueOnce({
      preview: true,
      invoice_id: INV_ID,
      invoice_number: 'WPC-2099-0001',
      customer_id: CUST_LIVE_ID,
      customer_name: 'Live Record',
      amount: 129,
      channels: 'Email and text',
      recipients: ['l***@example.invalid'],
      _version: { invoice_id: INV_ID, digest: 'r1' },
    });
    mockMessagesCreate
      .mockResolvedValueOnce({
        content: [{ type: 'tool_use', id: 'tu-receipt', name: 'resend_receipt', input: { invoice_number: 'WPC-2099-0001' } }],
      })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'Confirm resend.' }] });

    await withServer(async (baseUrl) => {
      const { status } = await postQuery(baseUrl, { prompt: 'resend receipt WPC-2099-0001', context: 'revenue' });
      expect(status).toBe(200);
      expect(mockCreatePendingAction).toHaveBeenCalledTimes(1);
      const { params } = mockCreatePendingAction.mock.calls[0][0];
      expect(params.invoice_id).toBe(INV_ID);
      expect(params.invoice_number).toBeUndefined();
    });
  });
});
