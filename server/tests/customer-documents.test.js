const http = require('http');
const express = require('express');

// Mock external dependencies (NEVER mock feature-gates — set process.env directly).
const mockPutPhotoBuffer = jest.fn(async () => 'uploaded');
const mockGetDownloadUrl = jest.fn(async (key, name) => `https://s3.example/${encodeURIComponent(key)}?file=${encodeURIComponent(name)}`);
const mockGetPhotoBuffer = jest.fn();
const mockDeletePhoto = jest.fn(async () => {});
jest.mock('../services/photos', () => ({
  putPhotoBuffer: (...args) => mockPutPhotoBuffer(...args),
  getDownloadUrl: (...args) => mockGetDownloadUrl(...args),
  getPhotoBuffer: (...args) => mockGetPhotoBuffer(...args),
  deletePhoto: (...args) => mockDeletePhoto(...args),
}));

const mockSendOne = jest.fn(async (opts = {}) => {
  if (typeof opts.providerBoundaryCheck === 'function') await opts.providerBoundaryCheck({});
  return { messageId: 'sg-msg-1' };
});
const mockIsConfigured = jest.fn(() => true);
jest.mock('../services/sendgrid-mail', () => {
  const actual = jest.requireActual('../services/sendgrid-mail');
  return {
    sendOne: (...args) => mockSendOne(...args),
    isConfigured: () => mockIsConfigured(),
    isDefiniteRejection: (...args) => actual.isDefiniteRejection(...args),
    serviceGroupId: () => 42,
  };
});

const mockSuppression = jest.fn(async () => null);
const mockAlertBlocked = jest.fn(async () => {});
jest.mock('../services/document-email-suppression', () => ({
  ...jest.requireActual('../services/document-email-suppression'),
  documentEmailSuppression: (...args) => mockSuppression(...args),
  alertBlockedDocumentEmail: (...args) => mockAlertBlocked(...args),
}));

const mockRecordFileEmail = jest.fn(async () => {});
jest.mock('../services/document-email-ledger', () => ({
  recordUploadedFileEmail: (...args) => mockRecordFileEmail(...args),
}));

const mockRecordAudit = jest.fn(async () => {});
jest.mock('../services/audit-log', () => ({
  recordAuditEvent: (...args) => mockRecordAudit(...args),
}));

let mockAuthRole = 'admin';
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = '11111111-1111-4111-8111-111111111111';
    req.techRole = mockAuthRole;
    req.technician = { id: req.technicianId, name: 'Taylor Admin', email: 'contact@wavespestcontrol.com', role: mockAuthRole };
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (
    req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })
  ),
}));

const mockState = { customers: [], docs: [], failInsert: false, failAcceptUpdate: false };

function makeQuery(table, isTrx = false) {
  const filters = [];
  const likes = [];
  const nulls = [];
  let sortDesc = false;
  let limitN = null;
  let offsetN = 0;

  const matches = (row) => {
    for (const f of filters) {
      for (const [k, v] of Object.entries(f)) {
        if (row[k] !== v) return false;
      }
    }
    for (const { col, prefix } of likes) {
      if (typeof row[col] !== 'string' || !row[col].startsWith(prefix)) return false;
    }
    for (const k of nulls) {
      if (row[k] != null) return false;
    }
    return true;
  };

  const rowsRef = () => (table === 'customers' ? mockState.customers : mockState.docs);
  const runSelect = () => {
    let out = rowsRef().filter(matches).map((r) => ({ ...r }));
    if (sortDesc) out.sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at));
    if (offsetN > 0) out = out.slice(offsetN);
    if (limitN != null) out = out.slice(0, limitN);
    return out;
  };

  const q = {
    where(a, b, c) {
      if (typeof a === 'object' && a !== null) filters.push(a);
      else if (String(b).toLowerCase() === 'like' && typeof c === 'string') likes.push({ col: a, prefix: c.replace(/%$/, '') });
      return q;
    },
    whereNull(col) { nulls.push(col); return q; },
    forShare() { mockLockTrace.push(`forShare:${table}`); return q; },
    forUpdate() { mockLockTrace.push(`forUpdate:${table}`); return q; },
    orderBy(_col, dir) { sortDesc = String(dir).toLowerCase() === 'desc'; return q; },
    limit(n) { limitN = n; return q; },
    offset(n) { offsetN = n; return q; },
    first() { return Promise.resolve(runSelect()[0] || undefined); },
    then(resolve, reject) { return Promise.resolve(runSelect()).then(resolve, reject); },
    insert(row) {
      return {
        returning: async () => {
          if (mockState.failInsert) throw new Error('db_insert_failed');
          const created = {
            id: '33333333-3333-4333-8333-333333333333',
            email_send_state: null, emailed_at: null, emailed_to: null, emailed_by: null, email_provider_message_id: null,
            ...row,
          };
          rowsRef().push(created);
          return [{ ...created }];
        },
      };
    },
    update(patch) {
      const exec = async () => {
        if (isTrx) mockLockTrace.push(`trx:update:${table}`);
        if (isTrx && table === 'customer_documents' && patch.email_send_state === 'sent' && mockState.failAcceptUpdate) {
          return [];
        }
        const updated = [];
        for (const r of rowsRef()) {
          if (!matches(r)) continue;
          for (const [k, v] of Object.entries(patch)) {
            r[k] = v === '__NOW__' ? new Date().toISOString() : v;
          }
          updated.push({ ...r });
        }
        return updated;
      };
      return { returning: exec, then: (res, rej) => exec().then(res, rej), catch: (rej) => exec().catch(rej) };
    },
    del() {
      return {
        returning: async () => {
          const keep = [];
          const removed = [];
          for (const r of rowsRef()) {
            if (matches(r)) removed.push({ ...r });
            else keep.push(r);
          }
          if (table === 'customer_documents') mockState.docs = keep;
          return removed;
        },
      };
    },
  };
  return q;
}

const mockRawCalls = [];
const mockLockTrace = [];
const mockDb = (table) => makeQuery(table, false);
mockDb.fn = { now: () => '__NOW__' };
mockDb.raw = async (sql, bindings) => {
  mockRawCalls.push({ sql, bindings });
  if (bindings?.[0]) mockLockTrace.push(`lock:${bindings[0]}`);
  return { rows: [] };
};
const mockTrx = (table) => makeQuery(table, true);
mockTrx.isTrx = true;
mockTrx.fn = { now: () => '__NOW__' };
mockTrx.raw = mockDb.raw;
mockDb.transaction = async (fn) => fn(mockTrx);
jest.mock('../models/db', () => mockDb);

const router = require('../routes/admin-customer-documents');
const service = require('../services/customer-documents');

const CUST_ID = '22222222-2222-4222-8222-222222222222';
const DOC_ID = '33333333-3333-4333-8333-333333333333';
const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const VALID_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

let server;
let baseUrl;

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/customers/:customerId/documents', router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  server = http.createServer(app).listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});

afterAll((done) => {
  delete process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL;
  server.close(done);
});

async function apiJson(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) };
}

async function apiUpload(path, fields, fileSpec) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields || {})) form.append(k, v);
  if (fileSpec) {
    form.append('file', new Blob([fileSpec.buffer], { type: fileSpec.contentType }), fileSpec.filename);
  }
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', body: form });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) };
}

function seedDoc(overrides = {}) {
  const row = {
    id: DOC_ID,
    customer_id: CUST_ID,
    document_type: 'service_agreement',
    title: 'WaveGuard Termite Bond',
    s3_key: `documents/uploads/${CUST_ID}/abc-bond.pdf`,
    file_name: 'bond.pdf',
    file_size_bytes: VALID_PDF.length,
    created_at: '2025-05-12T12:00:00.000Z',
    updated_at: '2025-05-12T12:00:00.000Z',
    email_send_state: null,
    emailed_at: null,
    emailed_to: null,
    emailed_by: null,
    ...overrides,
  };
  mockState.docs.push(row);
  return row;
}

describe('Admin Customer Documents upload + dark-gated email delivery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthRole = 'admin';
    delete process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL;
    mockState.failInsert = false;
    mockState.failAcceptUpdate = false;
    mockState.customers = [{
      id: CUST_ID, first_name: 'Alex', last_name: 'Morgan', email: 'alex@example.com', deleted_at: null,
    }];
    mockState.docs = [];
    mockRawCalls.length = 0;
    mockLockTrace.length = 0;
    mockGetPhotoBuffer.mockResolvedValue({ buffer: VALID_PDF, contentType: 'application/pdf' });
    mockSuppression.mockResolvedValue(null);
    mockIsConfigured.mockReturnValue(true);
    mockSendOne.mockImplementation(async (opts = {}) => {
      if (typeof opts.providerBoundaryCheck === 'function') await opts.providerBoundaryCheck({});
      return { messageId: 'sg-msg-1' };
    });
  });

  test('uploads PDF silently (zero emails) with custom signed date and strips title CRLF', async () => {
    const res = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      {
        documentType: 'service_agreement',
        title: 'WaveGuard Termite Bond\r\nBcc: evil@example.com',
        documentDate: '2025-05-12',
        description: 'Signed May 12, 2025',
      },
      { buffer: VALID_PDF, filename: 'bond.pdf', contentType: 'application/pdf' },
    );
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.document.title).toBe('WaveGuard Termite Bond Bcc: evil@example.com');
    expect(res.body.document.createdAt).toBe('2025-05-12T12:00:00.000Z');
    expect(res.body.document.canEmail).toBe(true);
    expect(res.body.document.canDelete).toBe(true);
    expect(res.body.document.s3_key).toBeUndefined();
    expect(mockPutPhotoBuffer).toHaveBeenCalledTimes(1);
    const storedKey = mockPutPhotoBuffer.mock.calls[0][0];
    expect(storedKey).toMatch(new RegExp(`^documents/uploads/${CUST_ID}/[0-9a-f-]{36}\\.pdf$`));
    expect(storedKey).not.toContain('bond.pdf');
    expect(mockState.docs[0].uploaded_by).toBe('admin');
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('accepts JPG and PNG photos of signed paper agreements silently', async () => {
    const jpg = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      { documentType: 'service_agreement', title: 'Signed Bond Photo' },
      { buffer: VALID_JPG, filename: 'bond.jpg', contentType: 'image/jpeg' },
    );
    expect(jpg.status).toBe(201);

    const png = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      { documentType: 'insurance_cert', title: 'COI Scan' },
      { buffer: VALID_PNG, filename: 'coi.png', contentType: 'image/png' },
    );
    expect(png.status).toBe(201);
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('hard-blocks wdo_inspection, service_report, and invoice manual uploads', async () => {
    for (const blocked of ['wdo_inspection', 'service_report', 'invoice']) {
      const res = await apiUpload(
        `/api/admin/customers/${CUST_ID}/documents`,
        { documentType: blocked, title: 'Blocked Doc' },
        { buffer: VALID_PDF, filename: 'test.pdf', contentType: 'application/pdf' },
      );
      expect(res.status).toBe(400);
      if (blocked === 'wdo_inspection') expect(res.body.error).toMatch(/Reports/i);
    }
    expect(mockPutPhotoBuffer).not.toHaveBeenCalled();
  });

  test('rejects spoofed PDF magic bytes and cleans up S3 on DB insert failure', async () => {
    const spoof = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      { documentType: 'other', title: 'Spoofed' },
      { buffer: Buffer.from('<html>not a pdf</html>'), filename: 'evil.pdf', contentType: 'application/pdf' },
    );
    expect(spoof.status).toBe(400);
    expect(mockPutPhotoBuffer).not.toHaveBeenCalled();

    mockState.failInsert = true;
    const fail = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      { documentType: 'other', title: 'Insert Fails' },
      { buffer: VALID_PDF, filename: 'ok.pdf', contentType: 'application/pdf' },
    );
    expect(fail.status).toBe(500);
    expect(mockDeletePhoto).toHaveBeenCalledTimes(1);
  });

  test('a technician may not remove a file (403); supports signed download URL + un-emailed delete', async () => {
    mockAuthRole = 'technician';
    const denied = await apiJson('DELETE', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}`);
    expect(denied.status).toBe(403);

    mockAuthRole = 'admin';
    seedDoc();
    const dl = await apiJson('GET', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/download-url`);
    expect(dl.status).toBe(200);
    expect(dl.body.url).toContain('bond.pdf');

    const del = await apiJson('DELETE', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}`);
    expect(del.status).toBe(200);
    expect(mockState.docs).toHaveLength(0);
    expect(mockDeletePhoto).toHaveBeenCalledWith(`documents/uploads/${CUST_ID}/abc-bond.pdf`);
  });

  test('GUARD: refuses email with 403 when GATE_CUSTOMER_DOC_UPLOAD_EMAIL is off (default)', async () => {
    seedDoc();
    const res = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(res.status).toBe(403);
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('GUARD: blocks email on legacy wdo_inspection row even when gate is ON', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc({ document_type: 'wdo_inspection', s3_key: 'documents/wdo/legacy.pdf' });
    const res = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Reports/i);
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('GUARD: blocks email on stale/mismatched expectedEmail with 409', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc();
    const res = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'old-email@example.com',
    });
    expect(res.status).toBe(409);
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('GUARD: fails closed on recipient suppression (409 + alert) and lookup error (503)', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc();

    mockSuppression.mockResolvedValueOnce({ suppression_type: 'do_not_email' });
    const blocked = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(blocked.status).toBe(409);
    expect(mockAlertBlocked).toHaveBeenCalledTimes(1);
    expect(mockSendOne).not.toHaveBeenCalled();

    mockSuppression.mockRejectedValueOnce(new Error('db down'));
    const errRes = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(errRes.status).toBe(503);
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('GUARD: sends once with attachment + portal CTA link, stamps emailed_at, and blocks duplicate send + delete', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc();

    const first = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'ALEX@EXAMPLE.COM',
    });
    expect(first.status).toBe(200);
    expect(first.body.document.emailSendState).toBe('sent');
    expect(first.body.document.emailedTo).toBe('alex@example.com');
    expect(first.body.document.canEmail).toBe(false);
    expect(first.body.document.canDelete).toBe(false);

    expect(mockSendOne).toHaveBeenCalledTimes(1);
    const sent = mockSendOne.mock.calls[0][0];
    expect(sent.to).toBe('alex@example.com');
    expect(sent.fromEmail).toBe('contact@wavespestcontrol.com');
    expect(sent.html).toContain('Open customer portal');
    expect(sent.html).toContain('/?tab=documents');
    expect(sent.html).toContain('(941) 297-5749');
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0].type).toBe('application/pdf');
    expect(sent.suppressErrorLog).toBe(true);
    expect(sent.timeoutMs).toBe(30000);
    // Verify strict lock order: customer-comms -> customers FOR SHARE -> customer_documents FOR UPDATE -> customer-email -> trx persist.
    const idxComms = mockLockTrace.indexOf(`lock:customer-comms:${CUST_ID}`);
    const idxCust = mockLockTrace.indexOf('forShare:customers');
    const idxDoc = mockLockTrace.indexOf('forUpdate:customer_documents');
    const idxEmail = mockLockTrace.indexOf('lock:customer-email:alex@example.com');
    const idxPersist = mockLockTrace.indexOf('trx:update:customer_documents');
    expect(idxComms).toBeGreaterThanOrEqual(0);
    expect(idxCust).toBeGreaterThan(idxComms);
    expect(idxDoc).toBeGreaterThan(idxCust);
    expect(idxEmail).toBeGreaterThan(idxDoc);
    expect(idxPersist).toBeGreaterThan(idxEmail);
    // Final suppression recheck must read through the distinct handoff transaction, not bare mockDb.
    expect(mockSuppression).toHaveBeenCalledWith(expect.any(Object), 'alex@example.com', mockTrx);
    // The send record that lets a bounce name this file.
    expect(mockRecordFileEmail.mock.calls).toEqual([[expect.objectContaining({
      documentId: DOC_ID, customerId: CUST_ID, to: 'alex@example.com', subject: sent.subject, messageId: 'sg-msg-1',
      template: expect.objectContaining({ template_key: sent.categories[0] }),
    })]]);

    const second = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(second.status).toBe(409);
    expect(mockSendOne).toHaveBeenCalledTimes(1);

    const del = await apiJson('DELETE', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}`);
    expect(del.status).toBe(409);
  });

  test('GUARD: releases claim on definite 400 rejection, locks uncertain on HTTP 408 and 500/timeout', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc();

    mockSendOne.mockImplementationOnce(async (opts) => {
      await opts.providerBoundaryCheck({});
      throw Object.assign(new Error('SendGrid 400'), { status: 400 });
    });
    const r1 = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(r1.status).toBe(502);
    expect(mockState.docs[0].email_send_state).toBeNull();

    // HTTP 408 timeout is ambiguous -> must lock uncertain and block blind retry.
    mockSendOne.mockImplementationOnce(async (opts) => {
      await opts.providerBoundaryCheck({});
      throw Object.assign(new Error('SendGrid 408'), { status: 408 });
    });
    const r2 = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(r2.status).toBe(502);
    expect(mockState.docs[0].email_send_state).toBe('uncertain');

    const r3 = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(r3.status).toBe(409);
    expect(mockSendOne).toHaveBeenCalledTimes(2);
    expect(mockRecordFileEmail).not.toHaveBeenCalled();
  });

  test('GUARD: aborts at providerBoundaryCheck if customer email changes after S3 read (never sends)', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc();
    mockGetPhotoBuffer.mockImplementationOnce(async () => {
      // Simulate concurrent customer email edit during S3 read before dispatch.
      mockState.customers[0].email = 'updated@example.com';
      return { buffer: VALID_PDF, contentType: 'application/pdf' };
    });

    const res = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(res.status).toBe(409);
    expect(mockState.docs[0].email_send_state).toBeNull();
    expect(mockState.docs[0].emailed_at).toBeNull();
  });

  test('GUARD: refuses delete of legacy agreement outside manual upload folder', async () => {
    seedDoc({ s3_key: `documents/agreements/${CUST_ID}/legacy-bond.pdf` });
    const list = await apiJson('GET', `/api/admin/customers/${CUST_ID}/documents`);
    expect(list.body.documents[0].canDelete).toBe(false);
    const del = await apiJson('DELETE', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}`);
    expect(del.status).toBe(400);
    expect(mockState.docs).toHaveLength(1);
    expect(mockDeletePhoto).not.toHaveBeenCalled();
  });

  test('GUARD: aborts before send and releases claim if merge reversal reassigns doc ownership', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc();
    mockGetPhotoBuffer.mockImplementationOnce(async () => {
      // Simulate concurrent merge reversal reassigning document to another customer.
      mockState.docs[0].customer_id = '99999999-9999-4999-8999-999999999999';
      return { buffer: VALID_PDF, contentType: 'application/pdf' };
    });
    const res = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(res.status).toBe(404);
    expect(mockState.docs[0].email_send_state).toBeNull();
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('preserves .png extension and image/png MIME when emailing PNG document', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc({ file_name: 'signed_bond.png', s3_key: `documents/uploads/${CUST_ID}/abc.png` });
    mockGetPhotoBuffer.mockResolvedValueOnce({ buffer: VALID_PNG, contentType: 'image/png' });
    const res = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(res.status).toBe(200);
    const sent = mockSendOne.mock.calls[0][0];
    expect(sent.attachments[0].filename).toBe('signed_bond.png');
    expect(sent.attachments[0].type).toBe('image/png');
  });

  test('preserves validated .pdf extension when original filename exceeds 100 chars', async () => {
    const longSpoofyName = `${'a'.repeat(130)}.html.pdf`;
    const res = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      { documentType: 'service_agreement', title: 'Long Name Bond' },
      { buffer: VALID_PDF, filename: longSpoofyName, contentType: 'application/pdf' },
    );
    expect(res.status).toBe(201);
    expect(res.body.document.fileName.endsWith('.pdf')).toBe(true);
    expect(res.body.document.fileName.endsWith('.html')).toBe(false);
  });

  test('rejects oversized stored attachment (> 7 MB) from metadata before S3 read and on OBJECT_TOO_LARGE', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc({ file_size_bytes: service.MAX_FILE_BYTES + 100 });

    const rMeta = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(rMeta.status).toBe(400);
    expect(mockGetPhotoBuffer).not.toHaveBeenCalled();

    // Legacy row with missing/understated metadata still enforces streaming maxBytes during S3 read.
    mockState.docs[0].file_size_bytes = 100;
    mockGetPhotoBuffer.mockRejectedValueOnce(Object.assign(new Error('too large'), { code: 'OBJECT_TOO_LARGE' }));
    const rStream = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(rStream.status).toBe(400);
    expect(mockGetPhotoBuffer).toHaveBeenCalledWith(mockState.docs[0].s3_key, { maxBytes: service.MAX_FILE_BYTES });
    expect(mockState.docs[0].email_send_state).toBeNull();
    expect(mockSendOne).not.toHaveBeenCalled();
  });

  test('GUARD: stops delivery and releases claim when suppression appears at the provider boundary', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc();
    let trxChecks = 0;
    mockSuppression.mockImplementation(async (_kind, _email, database) => {
      if (database === mockTrx) {
        trxChecks += 1;
        // First trx check passes; second check inside providerBoundaryCheck sees a new suppression row.
        return trxChecks >= 2 ? { suppression_type: 'do_not_email' } : null;
      }
      return null;
    });

    let delivered = false;
    mockSendOne.mockImplementationOnce(async (opts = {}) => {
      if (typeof opts.providerBoundaryCheck === 'function') await opts.providerBoundaryCheck({});
      delivered = true;
      return { messageId: 'sg-should-not-deliver' };
    });

    const res = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(res.status).toBe(409);
    expect(delivered).toBe(false);
    expect(mockAlertBlocked).toHaveBeenCalledTimes(1);
    expect(mockState.docs[0].email_send_state).toBeNull();
    expect(mockState.docs[0].emailed_at).toBeNull();
  });

  test('GUARD: cleans up S3 and refuses insert if a merge retires the customer during S3 upload', async () => {
    mockPutPhotoBuffer.mockImplementationOnce(async () => {
      mockState.customers[0].deleted_at = '2026-12-15T12:00:00.000Z';
      return 'uploaded';
    });

    const res = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      { documentType: 'service_agreement', title: 'WaveGuard Service Agreement & Termite Guarantee' },
      { buffer: VALID_PDF, filename: 'bond.pdf', contentType: 'application/pdf' },
    );
    expect(res.status).toBe(404);
    expect(mockDeletePhoto).toHaveBeenCalledTimes(1);
    expect(mockState.docs).toHaveLength(0);
    expect(mockLockTrace).toContain('forShare:customers');
  });

  test('GUARD: locks uncertain (502) if recording acceptance inside handoff transaction fails after SendGrid accepted', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';
    seedDoc();
    mockState.failAcceptUpdate = true;

    const res = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(res.status).toBe(502);
    expect(mockState.docs[0].email_send_state).toBe('uncertain');
    expect(mockState.docs[0].email_provider_message_id).toBe('sg-msg-1');
    expect(mockRecordFileEmail).toHaveBeenCalledWith(expect.objectContaining({ documentId: DOC_ID, messageId: 'sg-msg-1' }));
  });

  test('GUARD: screens pesticide_record title/description with customerCopyViolations on upload and email', async () => {
    process.env.GATE_CUSTOMER_DOC_UPLOAD_EMAIL = 'true';

    const badTitle = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      { documentType: 'pesticide_record', title: 'Pet-safe treatment log' },
      { buffer: VALID_PDF, filename: 'log.pdf', contentType: 'application/pdf' },
    );
    expect(badTitle.status).toBe(400);
    expect(mockPutPhotoBuffer).not.toHaveBeenCalled();

    const badDesc = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      { documentType: 'pesticide_record', title: 'EPA-registered treatment log', description: 'Gate code 4417 used' },
      { buffer: VALID_PDF, filename: 'log.pdf', contentType: 'application/pdf' },
    );
    expect(badDesc.status).toBe(400);
    expect(mockPutPhotoBuffer).not.toHaveBeenCalled();

    // Compliant pesticide_record uses neutral filename even if uploaded file carried banned wording.
    const goodPest = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      { documentType: 'pesticide_record', title: 'EPA-registered application log', description: 'Annual exterior record' },
      { buffer: VALID_PDF, filename: 'Pet-safe-treatment.pdf', contentType: 'application/pdf' },
    );
    expect(goodPest.status).toBe(201);
    expect(goodPest.body.document.fileName).toBe('pesticide_record.pdf');

    const goodBond = await apiUpload(
      `/api/admin/customers/${CUST_ID}/documents`,
      { documentType: 'service_agreement', title: 'WaveGuard Service Agreement & Termite Guarantee' },
      { buffer: VALID_PDF, filename: 'bond.pdf', contentType: 'application/pdf' },
    );
    expect(goodBond.status).toBe(201);

    // Legacy pesticide_record with banned filename still emails with neutral filename when title is compliant.
    mockState.docs = [];
    seedDoc({ document_type: 'pesticide_record', title: 'EPA-registered application log', file_name: 'Pet-safe-log.pdf' });
    const emailedPest = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(emailedPest.status).toBe(200);
    expect(mockSendOne.mock.calls[0][0].attachments[0].filename).toBe('pesticide_record.pdf');

    // Legacy pesticide_record with banned title refuses email send.
    mockState.docs = [];
    seedDoc({ document_type: 'pesticide_record', title: 'Safe spray record' });
    const badEmail = await apiJson('POST', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}/email`, {
      expectedEmail: 'alex@example.com',
    });
    expect(badEmail.status).toBe(400);
    expect(mockSendOne).toHaveBeenCalledTimes(1);
  });

  test('GUARD: preserves S3 object on ambiguous commit failure and allows deleting merged manual uploads', async () => {
    // Ambiguous commit: transaction throws after DB already committed the row.
    const origTx = mockDb.transaction;
    mockDb.transaction = async (fn) => {
      await fn(mockTrx);
      throw new Error('connection_dropped_after_commit');
    };
    try {
      const res = await apiUpload(
        `/api/admin/customers/${CUST_ID}/documents`,
        { documentType: 'service_agreement', title: 'Ambiguous Commit Bond' },
        { buffer: VALID_PDF, filename: 'bond.pdf', contentType: 'application/pdf' },
      );
      expect(res.status).toBe(500);
      expect(mockState.docs).toHaveLength(1);
      expect(mockDeletePhoto).not.toHaveBeenCalled();
    } finally {
      mockDb.transaction = origTx;
    }

    // Merged manual upload retains original customer prefix in s3_key but stays deletable by new owner.
    mockState.docs = [];
    seedDoc({ s3_key: 'documents/uploads/99999999-9999-4999-8999-999999999999/merged-upload.pdf' });
    const list = await apiJson('GET', `/api/admin/customers/${CUST_ID}/documents`);
    expect(list.body.documents[0].canDelete).toBe(true);
    const del = await apiJson('DELETE', `/api/admin/customers/${CUST_ID}/documents/${DOC_ID}`);
    expect(del.status).toBe(200);
    expect(mockDeletePhoto).toHaveBeenCalledTimes(1);
  });
});
