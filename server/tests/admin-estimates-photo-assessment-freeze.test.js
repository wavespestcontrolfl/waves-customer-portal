/**
 * The photo assessment on an estimate is frozen by the estimate's send (owner 2026-12-20). sendEstimateNow takes the
 * copy only when a provider really took the message, under the handoff time the same send stamps on the estimate (the
 * page shows a copy only while it carries that time), and once for each group sibling the send published. What the
 * copy holds and who may see it is the service's job, proven on real Postgres in estimate-photo-assessment.db.test.js;
 * here the service is a stand-in and the send harness is the one the roof points freeze suite uses.
 */

jest.mock('../models/db', () => {
  const mockDb = jest.fn();
  mockDb.raw = jest.fn((expr) => expr);
  mockDb.fn = { now: jest.fn(() => 'NOW()') };
  mockDb.transaction = jest.fn(async (fn) => fn(mockDb));
  return mockDb;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => next(),
  requireTechOrAdmin: (req, res, next) => next(),
  requireAdmin: (req, res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (url, opts = {}) => `https://short.test/${opts.channel}`),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true, providerMessageId: 'SM-synthetic-accepted' })),
}));
jest.mock('../routes/admin-sms-templates', () => ({
  getTemplate: jest.fn(async (_key, vars) => `SMS: ${vars.estimate_url}`),
}));
jest.mock('../services/estimate-lead-linkage', () => ({ leadIdForEstimate: jest.fn(async () => 'lead-9') }));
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
jest.mock('../services/lead-estimate-link', () => ({ markLinkedLeadEstimateSent: jest.fn() }));
jest.mock('../services/estimate-manual-acceptance', () => ({ markEstimateManuallyAccepted: jest.fn() }));
jest.mock('../services/admin-estimate-persistence', () => ({
  createOrReuseAdminEstimate: jest.fn(),
  estimateExpiresAt: jest.fn(() => new Date('2026-08-04T00:00:00.000Z')),
  estimateViewUrl: jest.fn((token) => `https://portal.wavespestcontrol.com/estimate/${token}`),
  staleCallLinkageReason: jest.requireActual('../services/admin-estimate-persistence').staleCallLinkageReason,
  completePendingInvalidation: jest.requireActual('../services/admin-estimate-persistence').completePendingInvalidation,
  takePendingInvalidation: jest.requireActual('../services/admin-estimate-persistence').takePendingInvalidation,
}));
jest.mock('../routes/estimate-public', () => ({
  acceptanceServiceLists: jest.fn(),
  buildPricingBundle: jest.fn(async () => ({})),
  bookingServiceFor: jest.fn(),
}));
jest.mock('../services/email-template-library', () => ({ sendTemplate: jest.fn() }));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => true),
  isDefiniteRejection: jest.requireActual('../services/sendgrid-mail').isDefiniteRejection,
}));
jest.mock('../services/automation-runner', () => ({ enrollCustomer: jest.fn() }));
jest.mock('../services/estimate-photo-assessment', () => ({
  ...jest.requireActual('../services/estimate-photo-assessment'),
  freezePhotoAssessmentForEstimate: jest.fn(async () => 'frozen'),
}));

const db = require('../models/db');
const router = require('../routes/admin-estimates');
const EmailTemplateLibrary = require('../services/email-template-library');
const { freezePhotoAssessmentForEstimate } = require('../services/estimate-photo-assessment');

function estimateRow(overrides = {}) {
  return {
    id: 'est-1',
    token: 'tok-1',
    status: 'sending',
    customer_id: 'cust-1',
    customer_name: 'Dana Reyes',
    customer_phone: '+19415550101',
    customer_email: 'dana@example.com',
    address: '12 Synthetic Way, Bradenton, FL 34203',
    monthly_total: '89',
    annual_total: '1068',
    estimate_data: null,
    created_at: '2026-07-01T12:00:00.000Z',
    updated_at: '2026-07-01T12:00:00.000Z',
    ...overrides,
  };
}

function makeBuilder(row) {
  const b = {};
  for (const m of ['where', 'whereIn', 'whereNull', 'whereNotNull', 'whereNotIn', 'whereRaw', 'forUpdate', 'select', 'orderBy', 'limit']) {
    b[m] = jest.fn(() => b);
  }
  b.first = jest.fn(async () => row);
  b.update = jest.fn(async () => 1);
  return b;
}

// The handoff time a send stamped on the estimate row: the newest deliveryState.lastDeliveredAt among the JSON merge
// patches it wrote (db.raw is a pass-through here, so its bindings are the patches).
function stampedHandoff() {
  const stamps = db.raw.mock.calls
    .map(([, bindings]) => { try { return JSON.parse(bindings[0]).deliveryState.lastDeliveredAt; } catch { return null; } })
    .filter(Boolean);
  return stamps[stamps.length - 1];
}
// Each estimate the send asked a copy for, with the handoff time it passed.
const frozen = () => freezePhotoAssessmentForEstimate.mock.calls.map(([estimate, opts]) => ({ id: estimate.id, ...opts }));

beforeEach(() => {
  jest.clearAllMocks();
  db.mockImplementation(() => makeBuilder(estimateRow()));
  db.raw = jest.fn((expr) => expr);
  db.fn = { now: jest.fn(() => 'NOW()') };
  db.transaction = jest.fn(async (fn) => fn(db));
  freezePhotoAssessmentForEstimate.mockResolvedValue('frozen');
  EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, providerAttempted: true, providerAccepted: true, message: { provider_message_id: 'sg-1' } });
});

// The claimed-sibling group send shape from admin-estimates-roof-points-freeze (one builder for every estimates query).
function groupSend({ failSiblingPublish = false } = {}) {
  const anchor = estimateRow({ estimate_group_id: 'grp-assessment' });
  const sibling = estimateRow({
    id: 'est-2', token: 'tok-2', status: 'draft', estimate_group_id: 'grp-assessment', estimate_data: '{}',
    address: '14 Synthetic Way, Bradenton, FL 34203',
  });
  db.mockImplementation(() => {
    const b = makeBuilder(anchor);
    let groupProbe = false; let claimable = false;
    b.where = jest.fn((clause) => { if (clause?.estimate_group_id && !clause.id) groupProbe = true; return b; });
    b.whereNot = jest.fn(() => b);
    b.whereIn = jest.fn((column, statuses) => { if (column === 'status' && statuses.includes('draft')) claimable = true; return b; });
    b.modify = jest.fn((callback) => { callback(b); return b; });
    b.first = jest.fn(async () => (groupProbe ? null : anchor));
    b.select = jest.fn(async () => (claimable ? [sibling] : []));
    b.then = (resolve, reject) => Promise.resolve(claimable ? [sibling] : []).then(resolve, reject);
    b.update = jest.fn(async (patch) => {
      if (patch.status === 'sending') sibling.status = 'sending';
      if (patch.sent_at && patch.expires_at && patch.followup_expiring_sent) {
        if (failSiblingPublish) throw new Error('sibling publication down');
        sibling.status = 'sent';
      }
      return 1;
    });
    return b;
  });
  return router.sendEstimateNow(anchor, 'email', { callerPreClaimed: true });
}

describe('sendEstimateNow: the photo assessment copy is taken at send', () => {
  test('a send a provider took asks for the copy once, under the handoff time it stamps on the estimate', async () => {
    const result = await router.sendEstimateNow(estimateRow(), 'email');
    expect(result.sent).toBe(true);
    const stamped = stampedHandoff();
    expect(Number.isFinite(Date.parse(stamped))).toBe(true);
    expect(frozen()).toEqual([{ id: 'est-1', deliveredAt: stamped }]);
  });

  test.each([
    ['ticked', { type: 'lawn', id: '11111111-2222-4333-8444-555555555555', actorId: null }, { photoAssessment: 'frozen' }],
    ['unticked', false, {}],
  ])('the Send window\'s box, %s, reaches the freeze, and the result tells staff only about a ticked one', async (_name, choice, told) => {
    const result = await router.sendEstimateNow(estimateRow(), 'email', { photoAssessment: choice });
    expect(frozen()).toEqual([{ id: 'est-1', deliveredAt: stampedHandoff(), choice }]);
    expect('photoAssessment' in result ? { photoAssessment: result.photoAssessment } : {}).toEqual(told);
  });

  test('a send no provider took asks for no copy: the customer keeps the one they were last sent', async () => {
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: false, providerAttempted: true, providerAccepted: false, error: 'rejected' });
    const result = await router.sendEstimateNow(estimateRow(), 'email');
    expect(result.sent).toBe(false);
    expect(frozen()).toEqual([]);
  });

  test('a send that reported sent without a provider handoff asks for no copy either', async () => {
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({ sent: true, providerAttempted: false, providerAccepted: false });
    const result = await router.sendEstimateNow(estimateRow(), 'email');
    expect(result.sent).toBe(true);
    expect(frozen()).toEqual([]);
  });

  test('the real step never throws into the send: with its table unreachable the copy is skipped', async () => {
    const real = jest.requireActual('../services/estimate-photo-assessment');
    const down = jest.fn(() => { throw new Error('estimate_photo_assessment_links is unreachable'); });
    down.transaction = (fn) => fn(down);
    process.env.GATE_ASSESSMENT_ESTIMATE_PAGE = 'true';
    try {
      const outcome = await real.freezePhotoAssessmentForEstimate(estimateRow(), { deliveredAt: '2026-12-20T15:00:00.000Z', knex: down });
      expect(outcome).toBe('skipped');
      // The switch was on and the storage was reached: 'skipped' is the failure being absorbed, not the gate.
      expect(down).toHaveBeenCalledWith(real.TABLE);
    } finally {
      delete process.env.GATE_ASSESSMENT_ESTIMATE_PAGE;
    }
  });

  test('a group send asks for a copy for the anchor and for each sibling it published, under the one handoff time', async () => {
    const result = await groupSend();
    expect(result.sent).toBe(true);
    const stamped = stampedHandoff();
    expect(frozen()).toEqual([{ id: 'est-1', deliveredAt: stamped }, { id: 'est-2', deliveredAt: stamped }]);
  });

  test('a sibling whose publication fails gets no copy; the anchor keeps its own', async () => {
    const result = await groupSend({ failSiblingPublish: true });
    expect(result.sent).toBe(true);
    expect(frozen()).toEqual([{ id: 'est-1', deliveredAt: stampedHandoff() }]);
  });
});
