/**
 * Guard tests for the Contracts direct-send workflow:
 *  - POST /admin/document-templates/:key/contracts (draftOnly, 422 inactive,
 *    server-side issuer defaults, client values.estimate stripping, global A-Z order)
 *  - POST /admin/contracts/:id/send (strict channels validation, single-token
 *    deliverDocumentRequestChannels handoff, signingUrl stripping, partial
 *    delivery status, expired-request refusal)
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const http = require('http');
const express = require('express');

const mockState = {
  templateRow: null,
  customerRow: null,
  lockedCustomerRow: null,
  insertedContract: null,
  insertedEvents: [],
  orderByCalls: [],
};

const mockDeliverChannels = jest.fn();

jest.mock('../models/db', () => {
  const makeBuilder = (table) => {
    const q = {
      _where: {},
      _forUpdate: false,
    };
    q.leftJoin = () => q;
    q.select = () => q;
    q.where = (arg1, arg2) => {
      if (typeof arg1 === 'object' && arg1) Object.assign(q._where, arg1);
      else if (arg1) q._where[arg1] = arg2;
      return q;
    };
    q.whereNot = () => q;
    q.whereNull = () => q;
    q.whereIn = () => q;
    q.orderBy = (col, dir) => {
      mockState.orderByCalls.push([col, dir]);
      return q;
    };
    q.limit = () => q;
    q.forUpdate = () => {
      q._forUpdate = true;
      return q;
    };
    q.first = async () => {
      if (table === 'document_templates as dt' || table === 'document_templates') {
        return mockState.templateRow;
      }
      if (table === 'document_template_versions') {
        if (!mockState.templateRow) return null;
        return {
          id: mockState.templateRow.active_version__id,
          template_id: mockState.templateRow.id,
          version_number: mockState.templateRow.active_version__version_number,
          title: mockState.templateRow.active_version__title,
          body: mockState.templateRow.active_version__body,
          signer_disclosure: mockState.templateRow.active_version__signer_disclosure,
        };
      }
      if (table === 'customers') {
        if (q._forUpdate) mockState.customerRowLocked = true;
        if (mockState.customerRowLocked && mockState.lockedCustomerRow !== undefined) return mockState.lockedCustomerRow;
        return mockState.customerRow;
      }
      if (table === 'customer_contracts as cc') {
        return mockState.insertedContract;
      }
      return null;
    };
    q.insert = (payload) => ({
      returning: async () => {
        if (table === 'customer_contracts') {
          mockState.insertedContract = { id: 'contract-created-1', ...payload };
          return [mockState.insertedContract];
        }
        mockState.insertedEvents.push({ table, payload });
        return [{ id: 'evt-1', ...payload }];
      },
      then: (resolve, reject) => {
        mockState.insertedEvents.push({ table, payload });
        return Promise.resolve([1]).then(resolve, reject);
      },
    });
    q.then = (resolve, reject) => {
      if (table === 'document_templates as dt') {
        return Promise.resolve(mockState.templateRow ? [mockState.templateRow] : []).then(resolve, reject);
      }
      return Promise.resolve([]).then(resolve, reject);
    };
    return q;
  };
  const db = jest.fn((table) => makeBuilder(table));
  db.raw = jest.fn(async () => ({ rows: [] }));
  db.transaction = async (cb) => cb(db);
  return db;
});

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = 'tech-admin-1';
    req.techRole = 'admin';
    req.technician = { id: 'tech-admin-1', first_name: 'Adam', last_name: 'Benetti', role: 'admin' };
    next();
  },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

jest.mock('../utils/customer-comms-lock', () => ({
  lockCustomerComms: jest.fn(async () => {}),
}));

jest.mock('../services/document-contract-delivery', () => ({
  deliverDocumentRequest: jest.fn(),
  deliverDocumentRequestChannels: (...args) => mockDeliverChannels(...args),
  documentRequestStats: jest.fn(async () => ({})),
  listDocumentRequests: jest.fn(async () => ({ requests: [], total: 0, page: 1, totalPages: 1 })),
  isMarketingCustomerGuide: () => false,
  marketingSmsConsentBasisForContract: async () => null,
}));

const templatesRouter = require('../routes/admin-document-templates');
const contractsRouter = require('../routes/admin-contracts');

const app = express();
app.use(express.json());
app.use('/api/admin/document-templates', templatesRouter);
app.use('/api/admin/contracts', contractsRouter);

let server;
let baseUrl;

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function apiReq(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function makeTemplateRow(overrides = {}) {
  return {
    id: 'tpl-1',
    template_key: 'service_agreement.bora_care',
    name: 'Bora-Care Treatment Agreement',
    category: 'service_agreement',
    document_type: 'service_agreement',
    status: 'active',
    requires_signature: true,
    expire_after_days: 14,
    active_version_id: 'ver-1',
    active_version__id: 'ver-1',
    active_version__template_id: 'tpl-1',
    active_version__version_number: 1,
    active_version__title: 'Bora-Care Wood Treatment Agreement',
    active_version__body: 'Customer: {{customer.name}}\nDate: {{service.date}}',
    active_version__signer_disclosure: 'I agree to sign electronically.',
    active_version__variables: ['customer.name', 'service.date'],
    active_version__required_fields: ['signedName'],
    ...overrides,
  };
}

function makeCustomer(overrides = {}) {
  return {
    id: 'cust-1',
    first_name: 'Jordan',
    last_name: 'Sample',
    email: 'jordan@example.test',
    phone: '+19415550100',
    address_line1: '100 Main St',
    city: 'Bradenton',
    state: 'FL',
    zip: '34211',
    active: true,
    deleted_at: null,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockState.templateRow = makeTemplateRow();
  mockState.customerRow = makeCustomer();
  mockState.lockedCustomerRow = undefined;
  mockState.customerRowLocked = false;
  mockState.insertedContract = null;
  mockState.insertedEvents = [];
  mockState.orderByCalls = [];
});

describe('admin-document-templates direct-send guards', () => {
  test('GET / orders templates globally A-Z by name instead of category', async () => {
    const res = await apiReq('GET', '/api/admin/document-templates');
    expect(res.status).toBe(200);
    expect(mockState.orderByCalls).toEqual([['dt.name', 'asc']]);
  });

  test('POST /:key/contracts with draftOnly=true creates a draft with no live token or shared_at', async () => {
    const res = await apiReq(
      'POST',
      '/api/admin/document-templates/service_agreement.bora_care/contracts',
      {
        customerId: 'cust-1',
        draftOnly: true,
        values: {
          service: { date: '2026-12-20' },
          estimate: { source: 'forged_accept_flow' },
        },
      },
    );

    expect(res.status).toBe(201);
    expect(res.body.signingUrl).toBeNull();
    expect(mockState.insertedContract).toMatchObject({
      status: 'draft',
      share_token_hash: null,
      share_token_expires_at: null,
      shared_at: null,
    });
    const savedVars = JSON.parse(mockState.insertedContract.document_variables_snapshot);
    expect(savedVars.estimate).toBeUndefined();
    expect(savedVars.service.date).toBe('2026-12-20');
    expect(mockState.insertedEvents.some((e) => e.payload?.event_type === 'share_link_created')).toBe(false);
  });

  test('POST /:key/contracts rejects an inactive customer with honest 422 CUSTOMER_INACTIVE', async () => {
    mockState.customerRow = makeCustomer({ active: false });

    const res = await apiReq(
      'POST',
      '/api/admin/document-templates/service_agreement.bora_care/contracts',
      {
        customerId: 'cust-1',
        draftOnly: true,
        values: { service: { date: '2026-12-20' } },
      },
    );

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('CUSTOMER_INACTIVE');
    expect(res.body.error).toMatch(/inactive/i);
    expect(mockState.insertedContract).toBeNull();
  });

  test('POST /:key/contracts returns 409 when customer becomes inactive under row lock', async () => {
    mockState.customerRow = makeCustomer({ active: true });
    mockState.lockedCustomerRow = makeCustomer({ active: false });

    const res = await apiReq(
      'POST',
      '/api/admin/document-templates/service_agreement.bora_care/contracts',
      {
        customerId: 'cust-1',
        draftOnly: true,
        values: { service: { date: '2026-12-20' } },
      },
    );

    expect(res.status).toBe(409);
    expect(mockState.insertedContract).toBeNull();
  });

  test('POST /:key/contracts auto-fills server-side issuer.name and issuer.date for FDACS-13692', async () => {
    mockState.templateRow = makeTemplateRow({
      template_key: 'consumer_notice.fdacs_13692',
      name: 'FDACS-13692 Consumer Notice Form',
      active_version__title: 'Consumer Notice Form (FDACS-13692)',
      active_version__body: 'Consumer: {{customer.name}}\nRep: {{issuer.name}} · {{issuer.date}}',
      active_version__variables: ['customer.name', 'issuer.name', 'issuer.date'],
    });

    const res = await apiReq(
      'POST',
      '/api/admin/document-templates/consumer_notice.fdacs_13692/contracts',
      { customerId: 'cust-1', draftOnly: true, values: {} },
    );

    expect(res.status).toBe(201);
    expect(mockState.insertedContract.contract_text_snapshot).toContain('Rep: Adam Benetti');
    expect(mockState.insertedContract.contract_text_snapshot).not.toContain('{{issuer.');
  });
});

describe('POST /api/admin/contracts/:id/send guards', () => {
  test('rejects invalid or empty channels array with 400 INVALID_CHANNEL', async () => {
    for (const bad of [[], null, ['fax'], ['email', 'push'], [123]]) {
      const res = await apiReq('POST', '/api/admin/contracts/contract-1/send', { channels: bad });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_CHANNEL');
    }
    expect(mockDeliverChannels).not.toHaveBeenCalled();
  });

  test('delivers both channels in one call (shared token) and strips raw signingUrl', async () => {
    mockDeliverChannels.mockResolvedValueOnce({
      ok: true,
      signingUrl: 'https://portal.example.test/contract/secret-token',
      contract: {
        id: 'contract-1',
        status: 'sent',
        signingUrl: 'https://portal.example.test/contract/secret-token',
      },
      deliveries: [
        { channel: 'email', ok: true, provider: 'sendgrid' },
        { channel: 'sms', ok: true, provider: 'twilio' },
      ],
    });

    const res = await apiReq('POST', '/api/admin/contracts/contract-1/send', { channels: ['email', 'sms', 'email'] });

    expect(res.status).toBe(200);
    expect(mockDeliverChannels).toHaveBeenCalledWith(
      'contract-1',
      expect.any(Object),
      { channels: ['email', 'sms'], action: 'send', disallowExpired: true },
    );
    expect(res.body.signingUrl).toBeUndefined();
    expect(res.body.contract.signingUrl).toBeUndefined();
    expect(res.body.ok).toBe(true);
    expect(res.body.deliveries).toHaveLength(2);
  });

  test('returns 200 with per-channel outcomes on partial delivery and 422 when all fail', async () => {
    mockDeliverChannels.mockResolvedValueOnce({
      ok: true,
      signingUrl: 'https://portal.example.test/contract/secret-token',
      contract: { id: 'contract-1', status: 'sent', signingUrl: 'https://portal.example.test/contract/secret-token' },
      deliveries: [
        { channel: 'email', ok: true, provider: 'sendgrid' },
        { channel: 'sms', ok: false, error: 'Recipient opted out', code: 'OPTED_OUT' },
      ],
    });

    const partial = await apiReq('POST', '/api/admin/contracts/contract-1/send', { channels: ['email', 'sms'] });
    expect(partial.status).toBe(200);
    expect(partial.body.ok).toBe(true);
    expect(partial.body.deliveries).toEqual([
      { channel: 'email', ok: true, provider: 'sendgrid' },
      { channel: 'sms', ok: false, error: 'Recipient opted out', code: 'OPTED_OUT' },
    ]);

    mockDeliverChannels.mockResolvedValueOnce({
      ok: false,
      signingUrl: null,
      contract: { id: 'contract-1', status: 'draft' },
      deliveries: [
        { channel: 'email', ok: false, error: 'Recipient email is suppressed (unsubscribe).', code: 'EMAIL_SUPPRESSED' },
        { channel: 'sms', ok: false, error: 'No recipient phone', code: 'DOCUMENT_RECIPIENT_MISSING' },
      ],
    });

    const failed = await apiReq('POST', '/api/admin/contracts/contract-1/send', { channels: ['email', 'sms'] });
    expect(failed.status).toBe(422);
    expect(failed.body.ok).toBe(false);
    expect(failed.body.error).toContain('Email: Recipient email is suppressed (unsubscribe).');
    expect(failed.body.error).toContain('SMS: No recipient phone');
    expect(failed.body.deliveries).toHaveLength(2);
  });

  test('forwards 409 DOCUMENT_REQUEST_EXPIRED when attempting to send an expired contract', async () => {
    const err = new Error('This expired document request cannot be sent. Create a new request instead.');
    err.status = 409;
    err.code = 'DOCUMENT_REQUEST_EXPIRED';
    mockDeliverChannels.mockRejectedValueOnce(err);

    const res = await apiReq('POST', '/api/admin/contracts/contract-1/send', { channels: ['email'] });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('DOCUMENT_REQUEST_EXPIRED');
  });
});
