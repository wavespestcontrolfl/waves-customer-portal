const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

jest.mock('../models/db', () => {
  const database = jest.fn();
  database.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  database.fn = { now: () => new Date('2026-01-01T12:00:00.000Z') };
  database.transaction = jest.fn(async (callback) => callback(database));
  return database;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => {
  const actual = jest.requireActual('../config/feature-gates');
  return {
    ...actual,
    isEnabled: jest.fn(() => false),
    gateEnvValue: jest.fn(() => false),
    termiteAnnualPlanSelectionEnabled: jest.fn(() => false),
    commercialProposalSignLive: () => false,
    commercialAutopayLive: jest.fn(() => false),
    buildingUseTaxLive: jest.fn(() => false),
  };
});
jest.mock('../services/email-fallback-gate', () => ({ smtpFallbackAllowed: jest.fn(() => false) }));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => true),
  isDefiniteRejection: jest.requireActual('../services/sendgrid-mail').isDefiniteRejection,
}));
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail: jest.fn() })) }));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (_url, options) => `https://portal.wavespestcontrol.com/s/synthetic-${options.channel}`),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true, providerMessageId: 'SM-synthetic-docs' })),
}));
jest.mock('../routes/admin-sms-templates', () => ({
  getTemplate: jest.fn(async (_key, vars) => `Synthetic estimate: ${vars.estimate_url.replace(/^https:\/\//, '')}`),
}));
jest.mock('../services/email-template-library', () => {
  const template = { template_key: 'estimate.delivery' };
  const version = { id: 'synthetic-email-version' };
  const renderTemplate = jest.fn(({ payload }) => ({
    subject: 'Synthetic estimate message',
    text: [payload.service_summary, payload.scope_summary, payload.estimate_url].filter(Boolean).join('\n'),
    html: '<p>Synthetic estimate message</p>',
  }));
  return {
    templateContentHash: jest.requireActual('../services/email-template-library').templateContentHash,
    loadTemplateByKey: jest.fn(async (key) => ({ template: { ...template, template_key: key }, activeVersion: version })),
    renderTemplate,
    renderVersion: jest.fn(async (id, payload) => renderTemplate({ template, version: { id }, payload })),
    sendTemplate: jest.fn(async ({ onQueued }) => {
      await onQueued?.();
      return { sent: true, providerAttempted: true, providerAccepted: true, message: { provider_message_id: 'synthetic-email-accepted' } };
    }),
  };
});
jest.mock('../services/estimate-lead-linkage', () => ({ leadIdForEstimate: jest.fn(async () => null) }));
jest.mock('../services/estimate-delivery-options', () => ({
  estimateDataHasQuoteRequirement: jest.fn(() => false),
  estimateDataHasUnresolvedManagerApproval: jest.fn(() => false),
  commercialRiskTypeReviewNeeded: jest.fn(() => false),
  validateEstimateDeliveryOptions: jest.fn(),
}));
jest.mock('../services/estimate-pricing-audit', () => ({
  buildEstimatePricingAudit: jest.fn(),
  buildEstimatePricingRiskBatch: jest.fn(),
  getLatestEstimatePricingAuditSnapshot: jest.fn(),
  saveEstimatePricingAuditSnapshot: jest.fn(),
}));
jest.mock('../services/lead-estimate-link', () => ({ markLinkedLeadEstimateSent: jest.fn(), stampFirstResponseByContact: jest.fn() }));
jest.mock('../services/estimate-manual-acceptance', () => ({ markEstimateManuallyAccepted: jest.fn() }));
jest.mock('../services/estimate-learning', () => ({ recordSentLearningEvent: jest.fn(), recordPreSendRevision: jest.fn() }));
jest.mock('../services/automation-runner', () => ({ enrollCustomer: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn() }));
jest.mock('../services/triage-auto-resolve', () => ({ deliveredEstimateScope: jest.fn(() => ({ lines: [] })) }));
jest.mock('../services/pdf/estimate-doc-pdf', () => ({
  buildEstimateProposalEmailAttachmentPreferred: jest.fn(async () => ({
    filename: 'synthetic-proposal.pdf',
    content: 'c3ludGhldGljLXByb3Bvc2Fs',
    type: 'application/pdf',
    disposition: 'attachment',
  })),
  buildEstimateEmailPdfAttachment: jest.fn(async () => ({
    filename: 'synthetic-estimate.pdf',
    content: 'c3ludGhldGljLWVzdGltYXRl',
    type: 'application/pdf',
    disposition: 'attachment',
  })),
  recordEmailedPdfDisclosure: jest.fn(async () => 'persisted'),
  ESTIMATE_EMAIL_PDF_NOTES: { delivery: 'Synthetic delivery PDF note.', followUp: 'Synthetic follow-up PDF note.' },
}));
jest.mock('../routes/estimate-public', () => ({
  reconcileFrozenMembershipSnapshot: jest.fn(async () => {}),
  composeEstimateDataPayload: jest.fn((...args) => require('./helpers/estimate-document-payload').documentPayloadFromRow(...args)),
  findLinkedUpcomingAppointment: jest.fn(async () => null),
  adoptionServiceModesForContract: jest.fn(() => []),
  acceptanceServiceLists: jest.fn(),
  bookingServiceFor: jest.fn(),
  buildPricingBundle: jest.fn(async () => ({ services: [] })),
  estimateClosedOnline: jest.fn(() => false),
}));
jest.mock('../services/admin-estimate-persistence', () => ({
  ...jest.requireActual('../services/admin-estimate-persistence'),
  staleCallLinkageReason: jest.fn(async () => null),
}));
jest.mock('../services/pricing-authority-gate', () => {
  const actual = jest.requireActual('../services/pricing-authority-gate');
  return { ...actual, gatedSendAuthorityPredicateApplies: jest.fn(() => false) };
});

const db = require('../models/db');
const featureGates = require('../config/feature-gates');
const router = require('../routes/admin-estimates');
const persistence = require('../services/admin-estimate-persistence');
const emailLibrary = require('../services/email-template-library');
const sendgrid = require('../services/sendgrid-mail');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const {
  MAX_PRODUCT_DOCS,
  MAX_SINGLE_DOC_BYTES,
  listCatalogProductDocs,
  validateProductDocsSelection,
  fetchProductDocAttachments,
  _private,
} = require('../services/estimate-product-docs');

const ID_TERMIDOR = '11111111-1111-4111-8111-111111111111';
const ID_LESCO = '22222222-2222-4222-8222-222222222222';
const ID_SNAPSHOT = '33333333-3333-4333-8333-333333333333';
const ID_INACTIVE = '44444444-4444-4444-8444-444444444444';
const ID_HTTP_UNSAFE = '55555555-5555-4555-8555-555555555555';
const ID_MISSING_LOCAL = '66666666-6666-4666-8666-666666666666';

let catalogRows;
let estimateRow;
let mutations;

function baseCatalog() {
  return [
    {
      id: ID_TERMIDOR,
      name: 'Termidor SC',
      category: 'termiticide',
      active_ingredient: 'Fipronil 9.1%',
      epa_reg_number: '7969-210',
      label_url: 'https://assets.syngentapmp.com/pdf/labels/termidor-sc-label.pdf',
      sds_url: 'https://assets.syngentapmp.com/pdf/sds/termidor-sc-sds.pdf',
      active: true,
    },
    {
      id: ID_LESCO,
      name: 'LESCO 0-0-16 Fertilizer',
      category: 'fertilizer',
      active_ingredient: 'Potash',
      epa_reg_number: null,
      label_url: '/labels/lesco-0-0-16-510513-label.pdf',
      sds_url: '/labels/lesco-spar-tech-micro-mix-511403-sds.pdf',
      active: true,
    },
    {
      id: ID_SNAPSHOT,
      name: 'Snapshot 2.5TG',
      category: 'herbicide',
      active_ingredient: 'Trifluralin + Isoxaben',
      epa_reg_number: '62719-175',
      label_url: 'https://labels.example.com/snapshot-label.pdf',
      sds_url: null,
      active: true,
    },
    {
      id: ID_INACTIVE,
      name: 'Archived Chemical',
      category: 'termiticide',
      active_ingredient: null,
      epa_reg_number: null,
      label_url: 'https://labels.example.com/archived.pdf',
      sds_url: null,
      active: false,
    },
    {
      id: ID_HTTP_UNSAFE,
      name: 'Insecure HTTP Label',
      category: 'pest',
      active_ingredient: null,
      epa_reg_number: null,
      label_url: 'http://labels.example.com/insecure.pdf',
      sds_url: null,
      active: true,
    },
  ];
}

function makeFakeDb() {
  return jest.fn((table) => {
    const filters = [];
    const matches = () => {
      if (table === 'products_catalog') return catalogRows;
      if (table === 'estimates') return estimateRow ? [estimateRow] : [];
      return [];
    };
    const filteredMatches = () => matches().filter((candidate) => filters.every((fn) => fn(candidate)));
    const builder = {};
    builder.where = jest.fn((key, value) => {
      if (typeof key === 'function') {
        key(builder);
        return builder;
      }
      for (const [field, expected] of Object.entries(typeof key === 'object' ? key : { [key]: value })) {
        filters.push((candidate) => candidate[field] === expected);
      }
      return builder;
    });
    builder.whereNot = jest.fn((fields) => {
      for (const [field, value] of Object.entries(fields)) filters.push((candidate) => candidate[field] !== value);
      return builder;
    });
    builder.whereIn = jest.fn((col, vals) => { filters.push((c) => vals.includes(c[col])); return builder; });
    builder.whereNotIn = jest.fn((col, vals) => { filters.push((c) => !vals.includes(c[col])); return builder; });
    builder.whereNull = jest.fn((col) => { filters.push((c) => c[col] == null); return builder; });
    builder.whereNotNull = jest.fn(() => builder);
    builder.orWhereNotNull = jest.fn(() => builder);
    builder.orWhere = jest.fn((key) => { if (typeof key === 'function') key(builder); return builder; });
    for (const m of ['whereRaw', 'orWhereRaw', 'forUpdate', 'leftJoin', 'join', 'orderBy', 'limit', 'transacting']) {
      builder[m] = jest.fn(() => builder);
    }
    builder.modify = jest.fn((cb) => { cb(builder); return builder; });
    builder.select = jest.fn(async () => filteredMatches().map((r) => structuredClone(r)));
    builder.first = jest.fn(async () => (filteredMatches().length ? structuredClone(filteredMatches()[0]) : null));
    builder.update = jest.fn(async (patch) => {
      mutations.push({ table, patch: { ...patch } });
      const targets = filteredMatches();
      if (!targets.length) return 0;
      const target = targets[0];
      for (const [key, value] of Object.entries(patch)) {
        if (key === 'estimate_data' && value?.sql) {
          const cur = typeof target.estimate_data === 'string' ? JSON.parse(target.estimate_data) : (target.estimate_data || {});
          if (value.sql.includes("'{estimatorEngine}'") && value.sql.includes("- 'delivering_at'")) {
            const eng = { ...(cur.estimatorEngine || {}) };
            delete eng.delivering_at;
            delete eng.delivering_token;
            target.estimate_data = { ...cur, estimatorEngine: eng };
          } else if (value.sql.includes("'{estimatorEngine}'") && value.sql.includes("'delivering_at'")) {
            target.estimate_data = { ...cur, estimatorEngine: { ...(cur.estimatorEngine || {}), delivering_at: value.bindings?.[0], delivering_token: value.bindings?.[1] } };
          } else if (value.bindings?.[0]) {
            target.estimate_data = { ...cur, ...JSON.parse(value.bindings[0]) };
          }
        } else if (key === 'estimate_data' && typeof value === 'string') {
          target.estimate_data = JSON.parse(value);
        } else if (key === 'status' && value?.sql) {
          target.status = target.viewed_at ? 'viewed' : 'sent';
        } else {
          target[key] = value;
        }
      }
      return 1;
    });
    return builder;
  });
}

function makeMockRequestImpl(routes) {
  return jest.fn((urlObj, opts, onResponse) => {
    const req = new EventEmitter();
    req.destroy = jest.fn((err) => {
      if (err) process.nextTick(() => req.emit('error', err));
    });
    req.end = jest.fn(() => {
      process.nextTick(() => {
        const key = typeof urlObj === 'string' ? urlObj : urlObj.toString();
        const handler = routes[key];
        if (!handler) {
          req.emit('error', new Error(`Unexpected URL ${key}`));
          return;
        }
        const res = new EventEmitter();
        res.destroy = jest.fn();
        const spec = typeof handler === 'function' ? handler(urlObj, opts) : handler;
        res.statusCode = spec.statusCode || 200;
        res.headers = spec.headers || {};
        onResponse(res);
        if (spec.chunks) {
          for (const chunk of spec.chunks) {
            if (res.destroy.mock.calls.length) break;
            res.emit('data', chunk);
          }
        } else if (spec.body !== undefined) {
          res.emit('data', Buffer.isBuffer(spec.body) ? spec.body : Buffer.from(spec.body));
        }
        if (!res.destroy.mock.calls.length) res.emit('end');
      });
    });
    return req;
  });
}

async function invokeRoute(routePath, method, body = {}, query = {}, params = null) {
  const layer = router.stack.find((entry) => entry.route?.path === routePath && entry.route?.methods[method]);
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((code) => { res.statusCode = code; return res; });
  res.set = jest.fn(() => res);
  res.json = jest.fn((value) => { res.body = value; return res; });
  const next = jest.fn();
  await layer.route.stack.at(-1).handle({ params: params || { id: estimateRow.id }, body, query }, res, next);
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  featureGates.isEnabled.mockImplementation(() => false);
  delete process.env.GATE_ESTIMATE_PRODUCT_DOCS;
  catalogRows = baseCatalog();
  mutations = [];
  estimateRow = {
    id: 'est-product-docs-1',
    token: 'synthetic-doc-token',
    status: 'draft',
    customer_id: null,
    estimate_group_id: null,
    price_locked_at: null,
    viewed_at: null,
    scheduled_at: null,
    pricing_authority: 'SERVER',
    customer_name: 'QA Recipient',
    customer_phone: '+19415550123',
    customer_email: 'qa@example.invalid',
    address: '100 Example Court, Bradenton, FL',
    service_interest: 'Pre-Slab Termite Treatment',
    monthly_total: '0',
    annual_total: '0',
    onetime_total: '2596',
    archived_at: null,
    created_at: new Date('2026-12-03T12:00:00.000Z'),
    updated_at: new Date('2026-12-03T12:00:00.000Z'),
    estimate_data: {
      preSlab: { product: 'Termidor SC', sqFt: 6500 },
      engineResult: { onetimeTotal: 2596, lineItems: [{ key: 'pre_slab', label: 'Pre-Slab Termite Treatment', amount: 2596 }] },
    },
  };
  const fakeDb = makeFakeDb();
  db.mockImplementation(fakeDb);
  sendgrid.isConfigured.mockReturnValue(true);
});

afterEach(() => {
  delete process.env.GATE_ESTIMATE_PRODUCT_DOCS;
});

describe('estimate-product-docs service', () => {
  test('listCatalogProductDocs filters active/safe URLs, omits raw URLs, and puts suggested items first', async () => {
    const fakeDb = makeFakeDb();
    const res = await listCatalogProductDocs(fakeDb, estimateRow);
    expect(res.enabled).toBe(true);
    expect(res.maxDocs).toBe(MAX_PRODUCT_DOCS);
    expect(res.products.map((p) => p.name)).toEqual([
      'Termidor SC',
      'LESCO 0-0-16 Fertilizer',
      'Snapshot 2.5TG',
    ]);
    expect(res.products[0]).toMatchObject({
      id: ID_TERMIDOR,
      hasLabel: true,
      hasSds: true,
      suggested: true,
    });
    expect(res.products[0]).not.toHaveProperty('label_url');
    expect(res.products[0]).not.toHaveProperty('sds_url');
  });

  test('listCatalogProductDocs respects GATE_ESTIMATE_PRODUCT_DOCS=false kill switch', async () => {
    process.env.GATE_ESTIMATE_PRODUCT_DOCS = 'false';
    const fakeDb = makeFakeDb();
    const res = await listCatalogProductDocs(fakeDb, estimateRow);
    expect(res).toEqual({ enabled: false, maxDocs: 4, products: [] });
    expect(fakeDb).not.toHaveBeenCalled();
  });

  test('validateProductDocsSelection enforces cap, schema, active DB ownership, and URL safety', async () => {
    const fakeDb = makeFakeDb();
    expect(await validateProductDocsSelection(fakeDb, null)).toEqual({ ok: true, items: [] });

    const tooMany = [
      { productId: ID_TERMIDOR, docType: 'label' },
      { productId: ID_TERMIDOR, docType: 'sds' },
      { productId: ID_LESCO, docType: 'label' },
      { productId: ID_LESCO, docType: 'sds' },
      { productId: ID_SNAPSHOT, docType: 'label' },
    ];
    expect(await validateProductDocsSelection(fakeDb, tooMany)).toMatchObject({ ok: false, code: 'INVALID_PRODUCT_DOCS' });
    expect(await validateProductDocsSelection(fakeDb, [{ productId: 'bad-id', docType: 'label' }])).toMatchObject({ ok: false });
    expect(await validateProductDocsSelection(fakeDb, [{ productId: ID_TERMIDOR, docType: 'other' }])).toMatchObject({ ok: false });
    expect(await validateProductDocsSelection(fakeDb, [
      { productId: ID_TERMIDOR, docType: 'label' },
      { productId: ID_TERMIDOR, docType: 'label' },
    ])).toMatchObject({ ok: false });
    expect(await validateProductDocsSelection(fakeDb, [{ productId: ID_INACTIVE, docType: 'label' }])).toMatchObject({ ok: false });
    expect(await validateProductDocsSelection(fakeDb, [{ productId: ID_SNAPSHOT, docType: 'sds' }])).toMatchObject({ ok: false });
    expect(await validateProductDocsSelection(fakeDb, [{ productId: ID_HTTP_UNSAFE, docType: 'label' }])).toMatchObject({ ok: false });

    const valid = await validateProductDocsSelection(fakeDb, [{ productId: ID_TERMIDOR, docType: 'label' }]);
    expect(valid).toEqual({
      ok: true,
      items: [{
        productId: ID_TERMIDOR,
        docType: 'label',
        name: 'Termidor SC',
        url: 'https://assets.syngentapmp.com/pdf/labels/termidor-sc-label.pdf',
      }],
    });
  });

  test('fetchProductDocAttachments reads real local /labels PDFs and rejects traversal & symlink escapes', async () => {
    const fakeDb = makeFakeDb();
    const res = await fetchProductDocAttachments(fakeDb, [
      { productId: ID_LESCO, docType: 'label' },
      { productId: ID_LESCO, docType: 'sds' },
    ]);
    expect(res.attachments).toHaveLength(2);
    expect(res.attachments[0]).toMatchObject({
      filename: 'LESCO-0-0-16-Fertilizer-Label.pdf',
      type: 'application/pdf',
      disposition: 'attachment',
    });
    expect(Buffer.from(res.attachments[0].content, 'base64').subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(res.summary[1].filename).toBe('LESCO-0-0-16-Fertilizer-SDS.pdf');

    expect(() => _private.readLocalLabelPdf('/labels/../package.json')).toThrow();
    expect(() => _private.readLocalLabelPdf('/etc/passwd')).toThrow();
    expect(() => _private.readLocalLabelPdf('/labels/not-a-pdf.txt')).toThrow();

    const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'labels-escape-parent-'));
    const tmpRoot = path.join(tmpParent, 'allowed');
    fs.mkdirSync(tmpRoot);
    const outsideFile = path.join(tmpParent, 'outside-secret.pdf');
    fs.writeFileSync(outsideFile, Buffer.from('%PDF-1.4\nsecret'));
    const linkPath = path.join(tmpRoot, 'escape.pdf');
    fs.symlinkSync(outsideFile, linkPath);
    try {
      expect(() => _private.readLocalLabelPdf('/labels/escape.pdf', [tmpRoot])).toThrow(/escapes/i);
    } finally {
      fs.rmSync(tmpParent, { recursive: true, force: true });
    }
  });

  test('fetchRemotePdf pins public IP, enforces %PDF-, and blocks SSRF targets & redirects', async () => {
    const requestImpl = makeMockRequestImpl({
      'https://assets.syngentapmp.com/pdf/labels/termidor-sc-label.pdf': {
        statusCode: 200,
        body: Buffer.from('%PDF-1.7\nTermidor SC synthetic payload'),
      },
      'https://assets.syngentapmp.com/html-page': {
        statusCode: 200,
        body: Buffer.from('<html><body>Not a PDF</body></html>'),
      },
      'https://assets.syngentapmp.com/redirect-private': {
        statusCode: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data' },
      },
      'https://assets.syngentapmp.com/redirect-loop': {
        statusCode: 302,
        headers: { location: 'https://assets.syngentapmp.com/redirect-loop' },
      },
    });
    const publicLookup = jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]);

    const pdfBuf = await _private.fetchRemotePdf(
      'https://assets.syngentapmp.com/pdf/labels/termidor-sc-label.pdf',
      { requestImpl, lookupImpl: publicLookup },
    );
    expect(pdfBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(requestImpl.mock.calls[0][1].agent).toBe(false);
    expect(requestImpl.mock.calls[0][1].servername).toBe('assets.syngentapmp.com');

    expect(_private.isPdfBuffer(Buffer.from([0xa5, 0x50, 0x44, 0x46, 0x2d, 0x31]))).toBe(false);
    const pinnedRes = await new Promise((resolve) => {
      requestImpl.mock.calls[0][1].lookup('assets.syngentapmp.com', { all: true }, (_e, addrs) => resolve(addrs));
    });
    expect(pinnedRes).toEqual([{ address: '93.184.216.34', family: 4 }]);

    for (const blockedUrl of [
      'http://assets.syngentapmp.com/a.pdf',
      'https://localhost/a.pdf',
      'https://127.0.0.1/a.pdf',
      'https://10.0.0.1/a.pdf',
      'https://169.254.169.254/a.pdf',
      'https://172.16.0.1/a.pdf',
      'https://192.168.1.1/a.pdf',
      'https://100.64.0.1/a.pdf',
      'https://[::1]/a.pdf',
      'https://[fc00::1]/a.pdf',
      'https://[fe80::1]/a.pdf',
      'https://[::ffff:127.0.0.1]/a.pdf',
      'https://[2001::1]/a.pdf',
      'https://[2002:7f00:1::]/a.pdf',
      'https://[2001:db8::1]/a.pdf',
      'https://[2001:2::1]/a.pdf',
      'https://user:pass@assets.syngentapmp.com/a.pdf',
      'https://assets.syngentapmp.com:8443/a.pdf',
    ]) {
      await expect(_private.fetchRemotePdf(blockedUrl, { requestImpl, lookupImpl: publicLookup })).rejects.toThrow();
    }

    const privateDnsLookup = jest.fn(async () => [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }]);
    await expect(_private.fetchRemotePdf('https://rebind.example.com/a.pdf', { requestImpl, lookupImpl: privateDnsLookup }))
      .rejects.toThrow(/private/i);

    await expect(_private.fetchRemotePdf('https://assets.syngentapmp.com/html-page', { requestImpl, lookupImpl: publicLookup }))
      .rejects.toThrow(/valid PDF/i);

    await expect(_private.fetchRemotePdf('https://assets.syngentapmp.com/redirect-private', { requestImpl, lookupImpl: publicLookup }))
      .rejects.toThrow(/Private IP literal/i);

    await expect(_private.fetchRemotePdf('https://assets.syngentapmp.com/redirect-loop', { requestImpl, lookupImpl: publicLookup }))
      .rejects.toThrow(/redirect hops/i);
  });

  test('fetchProductDocAttachments enforces per-document and cumulative byte ceilings', async () => {
    const bigRequest = makeMockRequestImpl({
      'https://assets.syngentapmp.com/pdf/labels/termidor-sc-label.pdf': {
        statusCode: 200,
        chunks: [Buffer.from('%PDF-1.4\n'), Buffer.alloc(MAX_SINGLE_DOC_BYTES + 10, 0x41)],
      },
    });
    const publicLookup = jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    await expect(fetchProductDocAttachments(makeFakeDb(), [{ productId: ID_TERMIDOR, docType: 'label' }], {
      requestImpl: bigRequest,
      lookupImpl: publicLookup,
    })).rejects.toThrow(/maximum allowed PDF size/i);

    const cumulativeRequest = makeMockRequestImpl({
      'https://assets.syngentapmp.com/pdf/labels/termidor-sc-label.pdf': {
        statusCode: 200,
        chunks: [Buffer.from('%PDF-1.4\n'), Buffer.alloc(8 * 1024 * 1024, 0x41)],
      },
      'https://assets.syngentapmp.com/pdf/sds/termidor-sc-sds.pdf': {
        statusCode: 200,
        chunks: [Buffer.from('%PDF-1.4\n'), Buffer.alloc(8 * 1024 * 1024, 0x42)],
      },
    });
    await expect(fetchProductDocAttachments(makeFakeDb(), [
      { productId: ID_TERMIDOR, docType: 'label' },
      { productId: ID_TERMIDOR, docType: 'sds' },
    ], {
      requestImpl: cumulativeRequest,
      lookupImpl: publicLookup,
    })).rejects.toThrow(/maximum allowed PDF size/i);
  });
});

describe('admin-estimates product docs routes', () => {
  test('GET /:id/product-docs returns catalog list and respects kill switch', async () => {
    const res = await invokeRoute('/:id/product-docs', 'get');
    expect(res.statusCode).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.products[0]).toMatchObject({ id: ID_TERMIDOR, suggested: true });

    process.env.GATE_ESTIMATE_PRODUCT_DOCS = 'false';
    const disabled = await invokeRoute('/:id/product-docs', 'get');
    expect(disabled.statusCode).toBe(200);
    expect(disabled.body).toEqual({ enabled: false, maxDocs: 4, products: [] });
  });

  test('POST /:id/send validates gate, email requirement, and selection shape before dispatching', async () => {
    process.env.GATE_ESTIMATE_PRODUCT_DOCS = 'false';
    const disabledRes = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      productDocs: [{ productId: ID_LESCO, docType: 'label' }],
    });
    expect(disabledRes.statusCode).toBe(403);
    expect(disabledRes.body.code).toBe('PRODUCT_DOCS_DISABLED');

    delete process.env.GATE_ESTIMATE_PRODUCT_DOCS;
    const smsRes = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'sms',
      productDocs: [{ productId: ID_LESCO, docType: 'label' }],
    });
    expect(smsRes.statusCode).toBe(400);
    expect(smsRes.body.code).toBe('PRODUCT_DOCS_REQUIRES_EMAIL');

    estimateRow.customer_email = '';
    const noEmailRes = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      productDocs: [{ productId: ID_LESCO, docType: 'label' }],
    });
    expect(noEmailRes.statusCode).toBe(400);
    expect(noEmailRes.body.code).toBe('PRODUCT_DOCS_REQUIRES_EMAIL');

    estimateRow.customer_email = 'qa@example.invalid';
    const badDocRes = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      productDocs: [{ productId: 'bad-id', docType: 'label' }],
    });
    expect(badDocRes.statusCode).toBe(400);
    expect(badDocRes.body.code).toBe('INVALID_PRODUCT_DOCS');
    expect(emailLibrary.sendTemplate).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('POST /:id/send fails closed with 422 before SMS and preserves editVersion if product doc fetch fails', async () => {
    catalogRows.push({
      id: ID_MISSING_LOCAL,
      name: 'Missing Local Label',
      category: 'fertilizer',
      label_url: '/labels/does-not-exist-on-disk.pdf',
      sds_url: null,
      active: true,
    });
    const beforeVersion = persistence.estimateEditVersion(estimateRow);
    const res = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'both',
      idempotencyKey: 'doc-fail-before-sms',
      expectedEditVersion: beforeVersion,
      productDocs: [{ productId: ID_MISSING_LOCAL, docType: 'label' }],
    });
    expect(res.statusCode).toBe(422);
    expect(res.body.code).toBe('ESTIMATE_PRODUCT_DOCS_FAILED');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(emailLibrary.sendTemplate).not.toHaveBeenCalled();
    expect(estimateRow.status).toBe('draft');
    expect(persistence.estimateEditVersion(estimateRow)).toBe(beforeVersion);
  });

  test('POST /:id/send attaches selected local product label PDFs to link-only or PDF emails and stores summary', async () => {
    const res = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      idempotencyKey: 'doc-link-only-send',
      productDocs: [{ productId: ID_LESCO, docType: 'label' }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.body.sent).toBe(true);
    expect(emailLibrary.sendTemplate).toHaveBeenCalledTimes(1);
    const emailArgs = emailLibrary.sendTemplate.mock.calls[0][0];
    expect(emailArgs.attachments).toHaveLength(1);
    expect(emailArgs.attachments[0]).toMatchObject({
      filename: 'LESCO-0-0-16-Fertilizer-Label.pdf',
      type: 'application/pdf',
      disposition: 'attachment',
    });
    expect(Buffer.from(emailArgs.attachments[0].content, 'base64').subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(res.body.channels.email.attachedProductDocs).toEqual([
      expect.objectContaining({
        productId: ID_LESCO,
        name: 'LESCO 0-0-16 Fertilizer',
        docType: 'label',
        filename: 'LESCO-0-0-16-Fertilizer-Label.pdf',
      }),
    ]);

    estimateRow.status = 'draft';
    emailLibrary.sendTemplate.mockClear();
    featureGates.isEnabled.mockImplementation((name) => name === 'estimateDocPdf');
    const withEstimatePdf = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      attachPdf: true,
      idempotencyKey: 'doc-plus-estimate-pdf-send',
      productDocs: [{ productId: ID_LESCO, docType: 'sds' }],
    });
    expect(withEstimatePdf.statusCode).toBe(200);
    expect(emailLibrary.sendTemplate.mock.calls[0][0].attachments.map((a) => a.filename)).toEqual([
      'synthetic-estimate.pdf',
      'LESCO-0-0-16-Fertilizer-SDS.pdf',
    ]);
  });

  test('POST /:id/send scheduled mode saves productDocs in scheduleReview and enforces binding', async () => {
    const future = new Date(Date.now() + 3600000).toISOString();
    const selection = [{ productId: ID_LESCO, docType: 'label' }];
    const scheduled = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      scheduledAt: future,
      idempotencyKey: 'sched-with-docs',
      productDocs: selection,
    });
    expect(scheduled.statusCode).toBe(200);
    expect(scheduled.body.scheduled).toBe(true);
    const attempt = estimateRow.estimate_data.manualSendAttempts.at(-1);
    expect(attempt.scheduleReview.productDocs).toEqual(selection);

    const bindingMismatch = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      scheduledAt: future,
      idempotencyKey: 'sched-with-docs',
      productDocs: [{ productId: ID_LESCO, docType: 'sds' }],
    });
    expect(bindingMismatch.statusCode).toBe(409);
  });

  test('inferred service line objects suggest matching categories even when service_interest is blank', async () => {
    const bareEstimate = {
      ...estimateRow,
      service_interest: null,
      estimate_data: {
        engineResult: {
          recurring: { services: [{ service: 'lawn', monthly: 110 }] },
        },
      },
    };
    const res = await listCatalogProductDocs(makeFakeDb(), bareEstimate);
    const snapshot = res.products.find((p) => p.id === ID_SNAPSHOT);
    const lesco = res.products.find((p) => p.id === ID_LESCO);
    expect(snapshot.suggested).toBe(true);
    expect(lesco.suggested).toBe(true);
  });

  test('fetchRemotePdf enforces wall-clock deadline even while stream drips bytes', async () => {
    const trickleRequest = jest.fn((_urlObj, _opts, onResponse) => {
      const req = new EventEmitter();
      req.destroy = jest.fn((err) => {
        if (err) process.nextTick(() => req.emit('error', err));
      });
      req.end = jest.fn(() => {
        process.nextTick(() => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          res.destroy = jest.fn();
          onResponse(res);
          res.emit('data', Buffer.from('%PDF-1.4\n'));
        });
      });
      return req;
    });
    const publicLookup = jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    await expect(_private.fetchRemotePdf(
      'https://assets.syngentapmp.com/pdf/labels/termidor-sc-label.pdf',
      { requestImpl: trickleRequest, lookupImpl: publicLookup, timeoutMs: 25 },
    )).rejects.toThrow(/deadline/i);
  });

  test('retrying completed send returns saved receipt even if catalog item was deactivated or gate disabled, and omits attachedProductDocs when not freshly accepted', async () => {
    const selection = [{ productId: ID_LESCO, docType: 'label' }];
    const first = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      idempotencyKey: 'replay-after-deactivate',
      productDocs: selection,
    });
    expect(first.statusCode).toBe(200);
    expect(first.body.channels.email.attachedProductDocs).toHaveLength(1);

    catalogRows[1].active = false;
    process.env.GATE_ESTIMATE_PRODUCT_DOCS = 'false';
    const replay = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      idempotencyKey: 'replay-after-deactivate',
      productDocs: selection,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.channels.email.attachedProductDocs).toHaveLength(1);

    delete process.env.GATE_ESTIMATE_PRODUCT_DOCS;
    catalogRows[1].active = true;
    estimateRow.status = 'draft';
    emailLibrary.sendTemplate.mockResolvedValueOnce({
      sent: true,
      providerAttempted: false,
      providerAccepted: false,
      message: { provider_message_id: 'deduped-earlier' },
    });
    const deduped = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      idempotencyKey: 'deduped-email-send',
      productDocs: selection,
    });
    expect(deduped.statusCode).toBe(200);
    expect(deduped.body.channels.email).not.toHaveProperty('attachedProductDocs');
  });

  test('fetchRemotePdf enforces wall-clock deadline even while DNS lookup hangs', async () => {
    const noopReq = jest.fn();
    const hungDnsLookup = jest.fn(() => new Promise(() => {}));
    await expect(_private.fetchRemotePdf(
      'https://assets.syngentapmp.com/pdf/labels/termidor-sc-label.pdf',
      { requestImpl: noopReq, lookupImpl: hungDnsLookup, timeoutMs: 25 },
    )).rejects.toThrow(/deadline/i);
    expect(noopReq).not.toHaveBeenCalled();
  });

  test('prepareProductDocsBeforeSend releases claimed group siblings if preflight DB read throws', async () => {
    const dbMock = makeFakeDb();
    db.mockImplementation((table) => {
      const inner = dbMock(table);
      if (table === 'estimates') {
        inner.first = jest.fn(async () => { throw new Error('transient db outage'); });
      }
      return inner;
    });
    const sibling = { id: 'sib-1', status: 'sending', priorStatus: 'draft', updated_at: new Date('2026-12-03T12:00:00.000Z') };
    await expect(router._internals.prepareProductDocsBeforeSend(
      estimateRow,
      'email',
      [{ productId: ID_LESCO, docType: 'label' }],
      [sibling],
    )).rejects.toThrow('transient db outage');
    expect(mutations.some((m) => m.table === 'estimates' && m.patch.status === 'draft')).toBe(true);
  });

  test('listCatalogProductDocs reads productKey/productLabel from stored oneTime.items and rejects malformed productDocs before no-doc replay', async () => {
    const oneTimeEstimate = {
      ...estimateRow,
      service_interest: null,
      estimate_data: {
        result: {
          oneTime: { items: [{ service: 'custom', productKey: 'termidor_sc', productLabel: 'Termidor SC' }] },
        },
      },
    };
    const listed = await listCatalogProductDocs(makeFakeDb(), oneTimeEstimate);
    expect(listed.products.find((p) => p.id === ID_TERMIDOR).suggested).toBe(true);

    const noDocSend = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      idempotencyKey: 'no-docs-key',
    });
    expect(noDocSend.statusCode).toBe(200);

    const badReplay = await invokeRoute('/:id/send', 'post', {
      sendMethod: 'email',
      idempotencyKey: 'no-docs-key',
      productDocs: 'bad-shape',
    });
    expect(badReplay.statusCode).toBe(400);
    expect(badReplay.body.code).toBe('INVALID_PRODUCT_DOCS');
  });
});
