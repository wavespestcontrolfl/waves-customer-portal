/**
 * Optional unchecked Service Guide PDF attachment on first-send estimate emails.
 */
jest.mock('../models/db', () => {
  const database = jest.fn();
  database.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  database.fn = { now: () => new Date('2026-01-01T12:00:00.000Z') };
  database.transaction = jest.fn(async (callback) => callback(database));
  return database;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => next(),
  requireTechOrAdmin: (req, res, next) => next(),
  requireAdmin: (req, res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn(() => false),
  gateEnvValue: jest.fn(() => false),
  termiteAnnualPlanSelectionEnabled: jest.fn(() => false),
  commercialProposalSignLive: () => false,
  commercialAutopayLive: jest.fn(() => false),
  buildingUseTaxLive: jest.fn(() => false),
  estimateProductDocsLive: jest.fn(() => false),
}));
jest.mock('../services/email-fallback-gate', () => ({ smtpFallbackAllowed: jest.fn(() => false) }));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => true),
  isDefiniteRejection: jest.requireActual('../services/sendgrid-mail').isDefiniteRejection,
}));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (url, options) => `https://portal.wavespestcontrol.com/s/synthetic-${options.channel}`),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true, providerMessageId: 'SM-guide-test' })),
}));
jest.mock('../routes/admin-sms-templates', () => ({
  getTemplate: jest.fn(async (key, vars) => `Estimate ready: ${vars.estimate_url}`),
}));
jest.mock('../services/email-template-library', () => ({
  templateContentHash: jest.requireActual('../services/email-template-library').templateContentHash,
  loadTemplateByKey: jest.fn(async (key) => ({ template: { template_key: key }, activeVersion: { id: 'ver-1' } })),
  renderTemplate: jest.fn(({ payload }) => ({
    subject: 'Your Waves estimate is ready',
    text: payload.estimate_url,
    html: `<p>${payload.estimate_url}</p>`,
  })),
  sendTemplate: jest.fn(async () => ({
    sent: true,
    providerAttempted: true,
    providerAccepted: true,
    message: { provider_message_id: 'sg-guide-1' },
  })),
}));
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
jest.mock('../services/estimate-learning', () => ({ recordSentLearningEvent: jest.fn(), recordPreSendRevision: jest.fn() }));
jest.mock('../services/automation-runner', () => ({ enrollCustomer: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn() }));
jest.mock('../services/triage-auto-resolve', () => ({ deliveredEstimateScope: jest.fn(() => ({ lines: [] })) }));
jest.mock('../services/admin-estimate-persistence', () => ({
  ...jest.requireActual('../services/admin-estimate-persistence'),
  staleCallLinkageReason: jest.fn(async () => null),
}));
jest.mock('../services/estimate-service-details', () => ({
  ...jest.requireActual('../services/estimate-service-details'),
  buildServiceDetailsContent: jest.fn(async (key) => ({ serviceKey: key, title: `${key} guide` })),
}));
jest.mock('../services/pdf/service-details-pdf', () => ({
  renderServiceDetailsPdf: jest.fn(async () => Buffer.from('%PDF-1.4 guide')),
}));
jest.mock('../routes/estimate-public', () => {
  const actual = jest.requireActual('../routes/estimate-public');
  return {
    ...actual,
    availableServiceGuidesForEstimate: jest.fn(async () => [{ key: 'pest_control', label: 'Pest Protection' }]),
    estimateServiceDetailsScope: jest.fn(async () => ({ keys: new Set(['pest_control']), lawnScope: null, mechanicalOnly: false })),
    reconcileFrozenMembershipSnapshot: jest.fn(async () => {}),
    composeEstimateDataPayload: jest.fn((...args) => require('./helpers/estimate-document-payload').documentPayloadFromRow(...args)),
    findLinkedUpcomingAppointment: jest.fn(async () => null),
    adoptionServiceModesForContract: jest.fn(() => []),
    buildPricingBundle: jest.fn(async () => ({ services: [{ key: 'pest_control' }] })),
    estimateClosedOnline: jest.fn(() => false),
  };
});

const express = require('express');
const db = require('../models/db');
const router = require('../routes/admin-estimates');
const { sendTemplate } = require('../services/email-template-library');
const { renderServiceDetailsPdf } = require('../services/pdf/service-details-pdf');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');

function makeEstimate(overrides = {}) {
  return {
    id: 'est-guide-1',
    token: 'tok-guide-1',
    status: 'draft',
    category: 'RESIDENTIAL',
    customer_id: 'cust-1',
    customer_name: 'Sam Tester',
    customer_email: 'sam@example.invalid',
    customer_phone: '+19415550199',
    address: '100 Main St, Bradenton, FL 34211',
    monthly_total: 49,
    annual_total: 588,
    onetime_total: 0,
    estimate_group_id: null,
    archived_at: null,
    price_locked_at: null,
    updated_at: '2026-12-04T00:00:00.000Z',
    estimate_data: {
      pricingAuthority: 'server',
      result: { recurring: { services: [{ service: 'pest_control', name: 'Pest Control', visitsPerYear: 4 }] } },
    },
    ...overrides,
  };
}

function wireDb(row) {
  let current = { ...row };
  db.mockImplementation((table) => {
    const chain = {
      where: jest.fn(() => chain),
      whereIn: jest.fn(() => chain),
      whereNull: jest.fn(() => chain),
      whereNotIn: jest.fn(() => chain),
      whereNotNull: jest.fn(() => chain),
      whereRaw: jest.fn(() => chain),
      andWhere: jest.fn(() => chain),
      orWhere: jest.fn(() => chain),
      modify: jest.fn((fn) => { fn(chain); return chain; }),
      forUpdate: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      select: jest.fn(async () => []),
      first: jest.fn(async () => (table === 'estimates' ? { ...current } : null)),
      update: jest.fn(async (patch) => {
        if (table === 'estimates') {
          current = { ...current, ...patch };
          return 1;
        }
        return 1;
      }),
    };
    return chain;
  });
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/estimates', router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
  return app;
}

describe('admin estimate send-preview & send with optional Service Guide PDF', () => {
  let server;
  let baseUrl;

  beforeAll((done) => {
    server = buildApp().listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      done();
    });
  });

  afterAll((done) => { server.close(done); });

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GATE_SERVICE_DETAILS_PDF;
    renderServiceDetailsPdf.mockResolvedValue(Buffer.from('%PDF-1.4 guide'));
    wireDb(makeEstimate());
  });

  test('send-preview returns availableServiceGuides for eligible estimates', async () => {
    const res = await fetch(`${baseUrl}/api/admin/estimates/est-guide-1/send-preview`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.availableServiceGuides).toEqual([{ key: 'pest_control', label: 'Pest Protection' }]);
  });

  test('POST /send attaches Waves_<key>_guide.pdf when attachServiceGuideKey is set', async () => {
    const res = await fetch(`${baseUrl}/api/admin/estimates/est-guide-1/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendMethod: 'email', attachServiceGuideKey: 'pest_control' }),
    });
    expect(res.status).toBe(200);
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    const emailArg = sendTemplate.mock.calls[0][0];
    expect(emailArg.attachments).toEqual([
      expect.objectContaining({
        filename: 'Waves_pest_control_guide.pdf',
        type: 'application/pdf',
        disposition: 'attachment',
      }),
    ]);
  });

  test('rejects selecting both attachPdf and attachServiceGuideKey on first send (400)', async () => {
    const res = await fetch(`${baseUrl}/api/admin/estimates/est-guide-1/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendMethod: 'email', attachPdf: true, attachServiceGuideKey: 'pest_control' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('MULTIPLE_FIRST_SEND_PDFS');
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  test('rejects invalid guide key (400) and fails closed 422 before SMS if guide PDF render fails', async () => {
    const badKeyRes = await fetch(`${baseUrl}/api/admin/estimates/est-guide-1/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendMethod: 'email', attachServiceGuideKey: 'lawn_care' }),
    });
    expect(badKeyRes.status).toBe(400);
    expect((await badKeyRes.json()).code).toBe('INVALID_SERVICE_GUIDE');

    renderServiceDetailsPdf.mockRejectedValueOnce(new Error('pdf boom'));
    const failRes = await fetch(`${baseUrl}/api/admin/estimates/est-guide-1/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendMethod: 'both', attachServiceGuideKey: 'pest_control' }),
    });
    expect(failRes.status).toBe(422);
    expect((await failRes.json()).code).toBe('SERVICE_GUIDE_PDF_FAILED');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  test('rejects SMS-only request carrying attachServiceGuideKey (400) before sending SMS', async () => {
    const res = await fetch(`${baseUrl}/api/admin/estimates/est-guide-1/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendMethod: 'sms', attachServiceGuideKey: 'pest_control' }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('SERVICE_GUIDE_REQUIRES_EMAIL');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  test('aborts before SMS or email when customer_email changes between initial read and delivery verdict (P0 race)', async () => {
    const baseRow = makeEstimate();
    let reads = 0;
    db.mockImplementation((table) => {
      const chain = {
        where: jest.fn(() => chain),
        whereIn: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        whereNotIn: jest.fn(() => chain),
        whereNotNull: jest.fn(() => chain),
        whereRaw: jest.fn(() => chain),
        andWhere: jest.fn(() => chain),
        orWhere: jest.fn(() => chain),
        modify: jest.fn((fn) => { fn(chain); return chain; }),
        forUpdate: jest.fn(() => chain),
        orderBy: jest.fn(() => chain),
        select: jest.fn(async () => []),
        first: jest.fn(async () => {
          if (table !== 'estimates') return null;
          reads += 1;
          return reads === 1 ? { ...baseRow } : { ...baseRow, customer_email: 'corrected@example.invalid' };
        }),
        update: jest.fn(async () => 1),
      };
      return chain;
    });
    const res = await fetch(`${baseUrl}/api/admin/estimates/est-guide-1/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendMethod: 'both', attachServiceGuideKey: 'pest_control' }),
    });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('ESTIMATE_REVIEW_STALE');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  test('succeeds across persisted delivery claim when estimate starts without estimatorEngine', async () => {
    const noEngineRow = makeEstimate({
      estimate_data: {
        result: { recurring: { services: [{ service: 'pest_control', name: 'Pest Control', visitsPerYear: 4 }] } },
      },
    });
    wireDb(noEngineRow);
    const res = await fetch(`${baseUrl}/api/admin/estimates/est-guide-1/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendMethod: 'both', attachServiceGuideKey: 'pest_control' }),
    });
    expect(res.status).toBe(200);
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    const emailArg = sendTemplate.mock.calls[0][0];
    expect(emailArg.attachments).toHaveLength(1);
  });

  test('ignores operational leadServiceHandoffAttempt stamp added after guide snapshot', async () => {
    const baseRow = makeEstimate();
    let reads = 0;
    db.mockImplementation((table) => {
      const chain = {
        where: jest.fn(() => chain), whereIn: jest.fn(() => chain), whereNull: jest.fn(() => chain),
        whereNotIn: jest.fn(() => chain), whereNotNull: jest.fn(() => chain), whereRaw: jest.fn(() => chain),
        andWhere: jest.fn(() => chain), orWhere: jest.fn(() => chain),
        modify: jest.fn((fn) => { fn(chain); return chain; }), forUpdate: jest.fn(() => chain),
        orderBy: jest.fn(() => chain), select: jest.fn(async () => []),
        first: jest.fn(async () => {
          if (table !== 'estimates') return null;
          reads += 1;
          if (reads >= 4) {
            return { ...baseRow, estimate_data: { ...baseRow.estimate_data, leadServiceHandoffAttempt: { parkId: 'pk-1', at: '2026-01-01T12:00:00Z' } } };
          }
          return { ...baseRow };
        }),
        update: jest.fn(async () => 1),
      };
      return chain;
    });
    const res = await fetch(`${baseUrl}/api/admin/estimates/est-guide-1/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendMethod: 'email', attachServiceGuideKey: 'pest_control' }),
    });
    expect(res.status).toBe(200);
    expect(sendTemplate).toHaveBeenCalledTimes(1);
  });
});
