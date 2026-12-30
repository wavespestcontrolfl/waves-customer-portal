// A photo assessment on its customer's estimate, through PostgreSQL and the real routes: the attach rule, the copy
// the estimate's send freezes, and what GET /api/estimates/:token/data then serves. Synthetic rows only, each test
// in a transaction that is rolled back.
// Skips without DATABASE_URL (CI runs it against the migrated database).
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  db.raw = (...args) => mockPg.raw(...args);
  db.transaction = (...args) => mockPg.transaction(...args);
  Object.defineProperty(db, 'fn', { get: () => mockPg.fn });
  Object.defineProperty(db, 'schema', { get: () => mockPg.schema });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockTechId = '11111111-2222-4333-8444-555555555555';
let mockRole = 'admin';
// The sign-in is a stub that names the role; the admin-only check is the real one. A staff preview of the estimate
// page needs the staff Bearer the route verifies: the stub accepts one token and nothing else.
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { req.technicianId = mockTechId; req.techRole = mockRole; next(); },
  verifyStaffBearer: jest.fn(async (req) => (req.headers.authorization === 'Bearer staff-ok' ? { id: mockTechId, role: 'admin' } : null)),
}));
// No message leaves the test.
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn(async () => ({ sent: true })) }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})), notifyCustomer: jest.fn(async () => ({})) }));
jest.mock('../services/automation-runner', () => ({ enrollCustomer: jest.fn(async () => ({})) }));
jest.mock('../services/lead-estimate-link', () => ({
  markLinkedLeadEstimateSent: jest.fn(async () => ({})),
  markLinkedLeadEstimateAccepted: jest.fn(async () => ({})),
  markLinkedLeadEstimateViewed: jest.fn(async () => ({})),
}));
jest.mock('../services/assessment-report-email', () => ({
  sendAssessmentReportEmail: jest.fn(async () => ({ ok: true })),
  TYPE_LABELS: { lawn: 'Lawn Assessment', pest: 'Pest Identification Report' },
}));
jest.mock('../services/photos', () => ({ getViewUrl: jest.fn(async () => 'https://signed.example/url') }));
jest.mock('../utils/funnel-photos', () => ({ storeFunnelPhotos: jest.fn(async () => {}) }));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const express = require('express');
const { randomUUID } = require('crypto');
const { buildDiagnosticReportContract } = require('../services/lawn-diagnostic-report');
const { deriveOverallScore } = require('../services/lawn-diagnostic-analyze');
const { buildPestReportContract, buildPublicPestReport, PEST_LIBRARY } = require('../services/pest-identification');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { freezePhotoAssessmentForEstimate, TABLE } = require('../services/estimate-photo-assessment');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(90000);
let database;
let mockPg;
let server;
let baseUrl;

const ADDRESS = '123 Synthetic Ave, Bradenton, FL 34205';
const SENT_1 = '2026-12-20T15:00:00.000Z';
const SENT_2 = '2026-12-21T15:00:00.000Z';
const MODEL_SUMMARY = 'The photos show chinch bug damage along the sunny edge, with some broadleaf weeds mixed in.';
const LAWN_CONTRACT = {
  ...buildDiagnosticReportContract({
    photos: [{ photo_id: 'photo-1', quality: 'adequate', limitations: [] }],
    findings: [
      { name: 'Chinch bug damage', confidence: 'high', severity: 'severe' },
      { name: 'Broadleaf weeds', confidence: 'moderate', severity: 'moderate' },
    ],
    products: [],
    compliance: {},
    seasonal_context: '',
  }),
  customer_summary: MODEL_SUMMARY,
};
const PEST_CONTRACT = buildPestReportContract({
  identification: { entry: PEST_LIBRARY.find((entry) => entry.slug === 'ghost-ant'), category: 'insect', confidence: 'high' },
  observations: ['small pale ants on the counter'],
  distinguishing_features: [],
  alternate_slugs: [],
});
// What the estimate itself needs to render as a sent, priced lawn estimate.
const ESTIMATE_DATA = {
  customerSelection: { frequency: 'monthly' },
  setupFeeQuote: { amount: 0, waived: true },
  result: {
    totals: { year2mo: 55, year2: 660 },
    recurring: {
      discount: 0, monthlyTotal: 55, grandTotal: 55,
      services: [{ name: 'Lawn Care', service: 'lawn_care', frequency: 'monthly', mo: 55, visitsPerYear: 12, perTreatment: 55, selected: true, isSelected: true }],
    },
    oneTime: { items: [], membershipFee: 0 },
  },
};

async function addCustomer() {
  const id = randomUUID();
  const tag = id.slice(0, 8);
  await mockPg('customers').insert({
    id, first_name: 'Pat', last_name: 'Synthetic', phone: testPhone(),
    email: `qa-${tag}@example.test`, active: true, address_line1: '123 Synthetic Ave', city: 'Bradenton', state: 'FL', zip: '34205',
  });
  return id;
}
// A sent estimate whose last real handoff was SENT_1, unless told otherwise.
async function addEstimate(customerId, over = {}) {
  const { deliveredAt = SENT_1, ...columns } = over;
  const id = randomUUID();
  const token = randomUUID().replace(/-/g, '');
  const data = deliveredAt ? { ...ESTIMATE_DATA, deliveryState: { firstDeliveredAt: deliveredAt, lastDeliveredAt: deliveredAt } } : ESTIMATE_DATA;
  await mockPg('estimates').insert({
    id, token, customer_id: customerId, status: 'sent', customer_name: 'Pat Synthetic', address: ADDRESS,
    monthly_total: 55, annual_total: 660, onetime_total: 0, waveguard_tier: 'Bronze', show_one_time_option: false,
    bill_by_invoice: false, category: 'RESIDENTIAL', estimate_data: JSON.stringify(data), sent_at: new Date(),
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), ...columns,
  });
  return mockPg('estimates').where({ id }).first();
}
const BASE_ROW = { mode: 'prospect', status: 'analyzed', source: 'admin' };
async function addLawn(customerId, over = {}) {
  const [row] = await mockPg('lawn_diagnostics').insert({
    ...BASE_ROW, customer_id: customerId, report_contract: JSON.stringify(LAWN_CONTRACT),
    overall_score: deriveOverallScore(LAWN_CONTRACT, null), ai_summary: MODEL_SUMMARY,
    contact_snapshot: JSON.stringify({ first_name: 'Pat' }), ...over,
  }).returning('*');
  return row;
}
async function addPest(customerId, over = {}) {
  const [row] = await mockPg('pest_identifications').insert({
    ...BASE_ROW, customer_id: customerId, report_contract: JSON.stringify(PEST_CONTRACT), species_slug: 'ghost-ant',
    category: 'insect', contact_snapshot: JSON.stringify({ first_name: 'Pat' }), ...over,
  }).returning('*');
  return row;
}
// The Send window: what it reads when it opens, and one confirmed text from it.
async function estimateCall(path, body) {
  const res = await fetch(`${baseUrl}/api/admin/estimates/${path}`, {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const offerOn = async (estimateId) => {
  const answer = await estimateCall(`${estimateId}/send-preview`);
  expect(answer.status).toBe(200);
  return answer.body.photoAssessmentOffer;
};
const sendText = (estimateId, over = {}) => estimateCall(`${estimateId}/send`, { sendMethod: 'sms', idempotencyKey: randomUUID(), ...over });
const pick = (type, row) => ({ photoAssessment: { type, id: row.id } });
const addDraft = (customerId, over = {}) => addEstimate(customerId, {
  status: 'draft', sent_at: null, deliveredAt: null, customer_phone: '+19415550142', customer_email: 'qa-send@example.test', ...over,
});
const linkOf = (estimateId) => mockPg(TABLE).where({ estimate_id: estimateId }).first();
const estimateNow = (id) => mockPg('estimates').where({ id }).first();
async function send(method, path, body) {
  const res = await fetch(`${baseUrl}/api/admin/photo-assessments/${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const attach = (type, assessmentId, estimateId) => send('POST', `${type}/${assessmentId}/estimate`, { estimate_id: estimateId });
async function pageData(token, { staff = false, query = '' } = {}) {
  const res = await fetch(`${baseUrl}/api/estimates/${token}/data${staff ? '?adminPreview=1' : query}`, {
    headers: staff ? { Authorization: 'Bearer staff-ok' } : {},
  });
  return { status: res.status, body: await res.json() };
}
// The page data of an estimate the caller can open: every "nothing shows" below is said of a 200.
async function page(token, options) {
  const answer = await pageData(token, options);
  expect(answer.status).toBe(200);
  return answer.body;
}
// A later real handoff of the estimate, as the send stamps it.
async function handOff(estimate, at) {
  const data = { ...estimate.estimate_data, deliveryState: { firstDeliveredAt: SENT_1, lastDeliveredAt: at } };
  await mockPg('estimates').where({ id: estimate.id }).update({ estimate_data: JSON.stringify(data) });
  return estimateNow(estimate.id);
}

describeDb('photo assessment on an estimate (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockPg = database;
    const app = express();
    app.use(express.json());
    app.use('/api/admin/photo-assessments', require('../routes/admin-photo-assessments'));
    app.use('/api/admin/estimates', require('../routes/admin-estimates'));
    app.use('/api/estimates', require('../routes/estimate-public'));
    app.use((err, _req, res, _next) => res.status(err.status || err.statusCode || 500).json({ error: err.message }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(async () => {
    process.env.GATE_ASSESSMENT_ESTIMATE_PAGE = 'true';
    mockRole = 'admin';
    mockPg = await database.transaction();
  });
  afterEach(async () => {
    delete process.env.GATE_ASSESSMENT_ESTIMATE_PAGE;
    const trx = mockPg;
    mockPg = database;
    await trx.rollback();
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  describe('attaching', () => {
    test('an assessment goes on its customer\'s estimate, and attaching publishes nothing', async () => {
      const customerId = await addCustomer();
      const draft = await addEstimate(customerId, { status: 'draft', sent_at: null, deliveredAt: null });
      const lawn = await addLawn(customerId);

      const attached = await attach('lawn', lawn.id, draft.id);
      expect(attached).toEqual({ status: 200, body: { success: true, estimate_id: draft.id } });
      expect(await linkOf(draft.id)).toMatchObject({
        assessment_type: 'lawn', assessment_id: lawn.id, attached_by: mockTechId, snapshot: null, delivered_at: null,
      });

      // The draft is still a draft, and still invisible to the customer.
      expect((await estimateNow(draft.id)).status).toBe('draft');
      expect((await pageData(draft.token)).status).toBe(404);

      // Staff reviewing the draft see what its send would freeze, marked as a preview.
      const review = await pageData(draft.token, { staff: true });
      expect(review.status).toBe(200);
      expect(review.body.photoAssessment).toMatchObject({ type: 'lawn', preview: true });
      expect(review.body.photoAssessment.report.findings.map((finding) => finding.name)).toEqual(['chinch bug activity', 'weed pressure']);
    });

    test('another customer\'s estimate, an estimate with no customer, and an assessment with no customer are refused', async () => {
      const customerId = await addCustomer();
      const lawn = await addLawn(customerId);
      const theirs = await addEstimate(await addCustomer());
      const nobodys = await addEstimate(null);
      const unlinked = await addLawn(null);
      const mine = await addEstimate(customerId);

      const refusals = [
        await attach('lawn', lawn.id, theirs.id),
        await attach('lawn', lawn.id, nobodys.id),
        await attach('lawn', unlinked.id, mine.id),
      ];
      expect(refusals.map((answer) => answer.status)).toEqual([409, 409, 409]);
      expect(refusals.map((answer) => answer.body.error)).toEqual([
        'This estimate belongs to a different customer. Send the assessment and the estimate separately.',
        'This estimate is not tied to a customer yet. Send the assessment and the estimate separately.',
        'Link this assessment to its customer first.',
      ]);
      expect(await mockPg(TABLE).whereIn('estimate_id', [theirs.id, nobodys.id, mine.id])).toEqual([]);
      expect((await attach('lawn', lawn.id, randomUUID())).status).toBe(404);
      expect((await attach('lawn', lawn.id, 'not-an-id')).status).toBe(404);
    });

    test('an address recorded on the assessment must be the estimate\'s', async () => {
      const customerId = await addCustomer();
      const estimate = await addEstimate(customerId);
      const elsewhere = await addLawn(customerId, { address_snapshot: JSON.stringify({ line1: '99 Other Road', city: 'Sarasota', state: 'FL', zip: '34232' }) });
      const here = await addLawn(customerId, { address_snapshot: JSON.stringify({ line1: '123 synthetic ave.', city: 'Bradenton', state: 'FL', zip: '34205' }) });

      expect(await attach('lawn', elsewhere.id, estimate.id)).toEqual({
        status: 409, body: { error: 'This assessment was recorded for a different address than the estimate. Send them separately.' },
      });
      expect(await linkOf(estimate.id)).toBeUndefined();
      expect((await attach('lawn', here.id, estimate.id)).status).toBe(200);
      expect((await linkOf(estimate.id)).assessment_id).toBe(here.id);
    });

    test('a technician login is refused', async () => {
      const customerId = await addCustomer();
      const estimate = await addEstimate(customerId);
      const lawn = await addLawn(customerId);
      mockRole = 'technician';

      expect(await attach('lawn', lawn.id, estimate.id)).toEqual({ status: 403, body: { error: 'Admin access required' } });
      expect((await send('DELETE', `lawn/${lawn.id}/estimate/${estimate.id}`)).status).toBe(403);
      expect(await linkOf(estimate.id)).toBeUndefined();
    });

    test('a website report the prospect has not unlocked is refused', async () => {
      const customerId = await addCustomer();
      const estimate = await addEstimate(customerId);
      const unclaimed = await addLawn(customerId, { source: 'public_funnel', claimed_at: null });

      const answer = await attach('lawn', unclaimed.id, estimate.id);
      expect(answer.status).toBe(409);
      expect(answer.body.error).toMatch(/has not unlocked the report yet/);
      expect(await linkOf(estimate.id)).toBeUndefined();
    });

    test('with the switch off nothing attaches', async () => {
      const customerId = await addCustomer();
      const estimate = await addEstimate(customerId);
      const lawn = await addLawn(customerId);
      delete process.env.GATE_ASSESSMENT_ESTIMATE_PAGE;

      expect(await attach('lawn', lawn.id, estimate.id)).toEqual({
        status: 403, body: { error: 'Assessments on estimates are not turned on yet.', code: 'GATE_DARK' },
      });
      expect(await linkOf(estimate.id)).toBeUndefined();
    });
  });

  describe('the copy frozen at send', () => {
    test('the page serves the copy frozen at send, and a later edit does not change it', async () => {
      const customerId = await addCustomer();
      let estimate = await addEstimate(customerId);
      const lawn = await addLawn(customerId, { pricing_snapshot: JSON.stringify({ service_label: 'Lawn program', tiers: [{ label: 'Standard', monthly: 55 }] }) });
      await attach('lawn', lawn.id, estimate.id);

      // Attached to an estimate already out: nothing shows until its next send.
      expect(await page(estimate.token)).not.toHaveProperty('photoAssessment');

      expect(await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1 })).toBe('frozen');
      const first = (await page(estimate.token)).photoAssessment;
      expect(Object.keys(first).sort()).toEqual(['report', 'type']);
      expect(first.type).toBe('lawn');
      expect(first.report.summary).toBe(MODEL_SUMMARY);
      expect(first.report.overall_status).toBe('Needs attention');
      expect(first.report.findings.map((finding) => finding.name)).toEqual(['chinch bug activity', 'weed pressure']);
      // The estimate page greets the customer itself, and the estimate is the price.
      for (const key of ['first_name', 'city', 'pricing']) expect(first.report).not.toHaveProperty(key);
      expect(JSON.stringify(first)).not.toContain('Lawn program');

      // The assessment changes after the send: the page the customer holds does not.
      const edited = { ...LAWN_CONTRACT, customer_summary: 'A different summary written after the send.' };
      await mockPg('lawn_diagnostics').where({ id: lawn.id }).update({ report_contract: JSON.stringify(edited) });
      expect((await page(estimate.token)).photoAssessment).toEqual(first);

      // A later send whose freeze did not land leaves the older copy off the page.
      estimate = await handOff(estimate, SENT_2);
      expect(await page(estimate.token)).not.toHaveProperty('photoAssessment');

      // That send's freeze takes the assessment as it stands now.
      expect(await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_2 })).toBe('frozen');
      expect((await page(estimate.token)).photoAssessment.report.summary).toBe('A different summary written after the send.');

      // An earlier send finishing late never undoes it.
      expect(await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1 })).toBe('skipped');
      expect(new Date((await linkOf(estimate.id)).delivered_at).toISOString()).toBe(SENT_2);
    });

    test('a pest identification rides the same way, without its own price or its own closing "what to do next" line', async () => {
      const customerId = await addCustomer();
      const estimate = await addEstimate(customerId);
      const pest = await addPest(customerId, { pricing_snapshot: JSON.stringify({ service_label: 'Pest plan', tiers: [{ label: 'Quarterly', monthly: 45 }] }) });
      await attach('pest', pest.id, estimate.id);

      expect(await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1 })).toBe('frozen');
      const served = (await page(estimate.token)).photoAssessment;
      expect(served.type).toBe('pest');
      expect(served.report.identified.label).toBe('Ghost Ants');
      // What was found, and what we recommend, read as on the report's own page.
      const own = buildPublicPestReport(pest);
      expect(served.report.about).toBe(own.about);
      expect(served.report.recommendation).toEqual(own.recommendation);
      // That page's price and its closing sentence (it points at that page's own quote form) stay on that page.
      expect(own.next_step).toEqual(expect.any(String));
      for (const key of ['first_name', 'city', 'pricing', 'next_step']) expect(served.report).not.toHaveProperty(key);
      expect(JSON.stringify(served)).not.toContain(own.next_step);
      expect(JSON.stringify(served)).not.toContain('Pest plan');
    });

    test('with the switch off the page data has no assessment key and no send freezes one', async () => {
      const customerId = await addCustomer();
      const plain = await addEstimate(customerId);
      const estimate = await addEstimate(customerId);
      const lawn = await addLawn(customerId);
      await attach('lawn', lawn.id, estimate.id);
      await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1 });
      expect(await page(estimate.token)).toHaveProperty('photoAssessment');

      delete process.env.GATE_ASSESSMENT_ESTIMATE_PAGE;
      const off = await page(estimate.token);
      expect(off).not.toHaveProperty('photoAssessment');
      // Key for key, the estimate reads like one that never had an assessment.
      expect(Object.keys(off).sort()).toEqual(Object.keys(await page(plain.token)).sort());
      expect(await freezePhotoAssessmentForEstimate(await handOff(estimate, SENT_2), { deliveredAt: SENT_2 })).toBe('skipped');
      expect(new Date((await linkOf(estimate.id)).delivered_at).toISOString()).toBe(SENT_1);
    });

    test('taking the assessment off is immediate, and a different assessment drops the copy the customer held', async () => {
      const customerId = await addCustomer();
      const estimate = await addEstimate(customerId);
      const lawn = await addLawn(customerId);
      const pest = await addPest(customerId);
      await attach('lawn', lawn.id, estimate.id);
      await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1 });

      // Attaching the same assessment again keeps the copy.
      await attach('lawn', lawn.id, estimate.id);
      expect((await page(estimate.token)).photoAssessment.type).toBe('lawn');

      // Another assessment replaces it: the lawn copy goes now, the pest copy waits for the next send.
      expect((await attach('pest', pest.id, estimate.id)).status).toBe(200);
      expect(await linkOf(estimate.id)).toMatchObject({ assessment_type: 'pest', assessment_id: pest.id, snapshot: null });
      expect(await page(estimate.token)).not.toHaveProperty('photoAssessment');

      await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1 });
      expect((await page(estimate.token)).photoAssessment.type).toBe('pest');
      // Taking off an assessment that is not the one attached changes nothing.
      expect((await send('DELETE', `lawn/${lawn.id}/estimate/${estimate.id}`)).body).toEqual({ success: true, removed: false });
      expect((await page(estimate.token)).photoAssessment.type).toBe('pest');
      expect((await send('DELETE', `pest/${pest.id}/estimate/${estimate.id}`)).body).toEqual({ success: true, removed: true });
      expect(await page(estimate.token)).not.toHaveProperty('photoAssessment');
    });

    test("a send racing a change of assessment never writes one assessment's report onto the other's row", async () => {
      const customerId = await addCustomer();
      const estimate = await addEstimate(customerId);
      const lawn = await addLawn(customerId);
      const pest = await addPest(customerId);
      await attach('lawn', lawn.id, estimate.id);

      // Staff swap the assessment while the send is between reading the lawn assessment and writing its copy.
      let swapped = false;
      const racing = (table) => {
        const query = mockPg(table);
        if (table !== 'lawn_diagnostics' || swapped) return query;
        swapped = true;
        const first = query.first.bind(query);
        query.first = async (...args) => {
          const row = await first(...args);
          await attach('pest', pest.id, estimate.id);
          return row;
        };
        return query;
      };
      racing.fn = mockPg.fn;
      racing.transaction = (fn) => fn(racing);

      expect(await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1, knex: racing })).toBe('skipped');
      expect(swapped).toBe(true);
      expect(await linkOf(estimate.id)).toMatchObject({ assessment_type: 'pest', assessment_id: pest.id, snapshot: null });
      expect(await page(estimate.token)).not.toHaveProperty('photoAssessment');
    });

    test('an estimate that has moved to another customer or address stops showing the copy', async () => {
      const customerId = await addCustomer();
      const estimate = await addEstimate(customerId);
      const lawn = await addLawn(customerId);
      await attach('lawn', lawn.id, estimate.id);
      await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1 });
      expect(await page(estimate.token)).toHaveProperty('photoAssessment');

      await mockPg('estimates').where({ id: estimate.id }).update({ address: '99 Other Road, Sarasota, FL 34232' });
      expect(await page(estimate.token)).not.toHaveProperty('photoAssessment');
      await mockPg('estimates').where({ id: estimate.id }).update({ address: ADDRESS, customer_id: await addCustomer() });
      expect(await page(estimate.token)).not.toHaveProperty('photoAssessment');
    });

    test('a send after the assessment left the customer clears the copy instead of freezing it', async () => {
      const customerId = await addCustomer();
      let estimate = await addEstimate(customerId);
      const lawn = await addLawn(customerId);
      await attach('lawn', lawn.id, estimate.id);
      await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1 });

      await mockPg('lawn_diagnostics').where({ id: lawn.id }).update({ customer_id: await addCustomer() });
      estimate = await handOff(estimate, SENT_2);
      expect(await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_2 })).toBe('cleared');
      expect((await linkOf(estimate.id)).snapshot).toBeNull();
      expect(await page(estimate.token)).not.toHaveProperty('photoAssessment');
      // Staff reviewing it see nothing to preview either.
      expect(await page(estimate.token, { staff: true })).not.toHaveProperty('photoAssessment');
    });

    // A WDO inspection or pre-slab termite estimate is a compliance document: no assessment narrative on it.
    test('a WDO estimate shows no assessment, frozen for the customer or previewed for staff', async () => {
      const customerId = await addCustomer();
      const deliveryState = { firstDeliveredAt: SENT_1, lastDeliveredAt: SENT_1 };
      const wdo = {
        ...ESTIMATE_DATA,
        deliveryState,
        result: { ...ESTIMATE_DATA.result, oneTime: { items: [{ name: 'WDO Inspection', service: 'wdo_inspection', price: 175 }], membershipFee: 0 } },
      };
      const estimate = await addEstimate(customerId, { estimate_data: JSON.stringify(wdo), onetime_total: 175 });
      const lawn = await addLawn(customerId);
      await attach('lawn', lawn.id, estimate.id);
      expect(await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1 })).toBe('frozen');

      const customerPage = await page(estimate.token);
      // The page really is the regulated surface, so the absence below is the rule and not an unrendered estimate.
      expect(JSON.stringify(customerPage)).toContain('"regulatedCertificateSurface":true');
      expect(customerPage).not.toHaveProperty('photoAssessment');
      expect(await page(estimate.token, { staff: true })).not.toHaveProperty('photoAssessment');

      // Control: the same estimate without the WDO line shows the copy that send froze. A real edit stamps
      // updated_at, which keys the page's price cache, so the control stamps it too.
      await mockPg('estimates').where({ id: estimate.id }).update({
        estimate_data: JSON.stringify({ ...ESTIMATE_DATA, deliveryState }), onetime_total: 0, updated_at: new Date(Date.now() + 60 * 1000),
      });
      const ordinary = await page(estimate.token);
      expect(JSON.stringify(ordinary)).not.toContain('regulatedCertificateSurface');
      expect(ordinary.photoAssessment.type).toBe('lawn');
    });

    test('the emailed document pass leaves the assessment out', async () => {
      const customerId = await addCustomer();
      const estimate = await addEstimate(customerId);
      const lawn = await addLawn(customerId);
      await attach('lawn', lawn.id, estimate.id);
      await freezePhotoAssessmentForEstimate(estimate, { deliveredAt: SENT_1 });

      const document = await pageData(estimate.token, { query: '?mode=pdf' });
      expect(document.status).toBe(200);
      expect(document.body).not.toHaveProperty('photoAssessment');
    });
  });

  describe('the Send window\'s box', () => {
    const HOME = { line1: '123 Synthetic Ave', city: 'Bradenton', state: 'FL', zip: '34205' };
    const REWORDED = 'Chinch bugs are thinning the lawn by the driveway.';
    const editsOf = async (row) => (await mockPg('lawn_diagnostics').where({ id: row.id }).first('staff_edits')).staff_edits;
    beforeEach(() => {
      sendCustomerMessage.mockReset();
      sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM-synthetic' });
    });

    test('offers the newest ready lawn or pest assessment at that home, named by type, day and finding', async () => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      expect(await offerOn(estimate.id)).toBeUndefined();

      const lawn = await addLawn(customerId, { created_at: '2026-12-18T15:00:00.000Z', address_snapshot: JSON.stringify(HOME) });
      expect(await offerOn(estimate.id)).toEqual({ type: 'lawn', id: lawn.id, label: 'Lawn assessment, Dec 18, 2026: chinch bug activity' });
      const pest = await addPest(customerId, { created_at: '2026-12-19T15:00:00.000Z' });
      expect(await offerOn(estimate.id)).toEqual({ type: 'pest', id: pest.id, label: 'Pest identification, Dec 19, 2026: Ghost Ants' });
      // One that may not go out is passed over for the next one that may.
      await mockPg('pest_identifications').where({ id: pest.id }).update({ status: 'archived' });
      expect((await offerOn(estimate.id)).id).toBe(lawn.id);

      delete process.env.GATE_ASSESSMENT_ESTIMATE_PAGE;
      expect(await offerOn(estimate.id)).toBeUndefined();
    });

    test('however many archived ones came after it, the ready one is still offered', async () => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      const ready = await addLawn(customerId, { address_snapshot: JSON.stringify(HOME), created_at: new Date(Date.now() - 60000) });
      for (let i = 0; i < 11; i += 1) await addLawn(customerId, { address_snapshot: JSON.stringify(HOME), status: 'archived' });
      expect((await offerOn(estimate.id)).id).toBe(ready.id);
    });

    test('offers nothing from another customer or another home, or while it is unclear which of two homes it was', async () => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      await addLawn(await addCustomer());
      await addLawn(customerId, { address_snapshot: JSON.stringify({ line1: '99 Other Road', city: 'Sarasota', state: 'FL', zip: '34232' }) });
      await addLawn(customerId, { source: 'public_funnel', claimed_at: null });
      expect(await offerOn(estimate.id)).toBeUndefined();

      // No address recorded: the customer's own home, until a second property is on file.
      const unplaced = await addLawn(customerId);
      expect((await offerOn(estimate.id)).id).toBe(unplaced.id);
      const elsewhere = await addDraft(customerId, { address: '99 Other Road, Sarasota, FL 34232' });
      expect((await offerOn(elsewhere.id))?.id).not.toBe(unplaced.id);
      for (const line1 of ['123 Synthetic Ave', '99 Other Road']) {
        await mockPg('customer_properties').insert({ customer_id: customerId, address_line1: line1, city: 'Bradenton', state: 'FL', zip: '34205' });
      }
      expect(await offerOn(estimate.id)).toBeUndefined();
    });

    test('ticked: one text goes out, the page shows the assessment with the latest saved edits, and its own report is released with them', async () => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      const lawn = await addLawn(customerId, { address_snapshot: JSON.stringify(HOME), staff_edits: JSON.stringify({ draft: { summary: REWORDED }, released: null }) });

      const sent = await sendText(estimate.id, pick('lawn', lawn));
      expect(sent.body).toMatchObject({ sent: true, photoAssessment: 'frozen' });
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
      const shown = (await page(estimate.token)).photoAssessment;
      expect(shown.type).toBe('lawn');
      expect(shown.report.summary).toBe(REWORDED);
      expect((await editsOf(lawn)).released).toEqual({ summary: REWORDED });
      expect((await linkOf(estimate.id)).attached_by).toBe(mockTechId);
    });

    test('unticked at a resend: the assessment comes off the page', async () => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      const lawn = await addLawn(customerId, { address_snapshot: JSON.stringify(HOME) });
      await sendText(estimate.id, pick('lawn', lawn));
      expect(await page(estimate.token)).toHaveProperty('photoAssessment');

      expect((await sendText(estimate.id, { photoAssessment: false })).body.sent).toBe(true);
      expect(await page(estimate.token)).not.toHaveProperty('photoAssessment');
      expect(await linkOf(estimate.id)).toBeUndefined();
    });

    test('a send that names no choice keeps the assessment but never puts out edits staff have only saved', async () => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      const lawn = await addLawn(customerId, { address_snapshot: JSON.stringify(HOME) });
      await sendText(estimate.id, pick('lawn', lawn));
      await mockPg('lawn_diagnostics').where({ id: lawn.id }).update({ staff_edits: JSON.stringify({ draft: { summary: REWORDED }, released: null }) });

      expect((await sendText(estimate.id)).body.sent).toBe(true);
      expect((await page(estimate.token)).photoAssessment.report.summary).toBe(MODEL_SUMMARY);
      expect((await editsOf(lawn)).released).toBeNull();
    });

    test('a send that reaches nobody changes nothing: not the page, not the saved edits', async () => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      const lawn = await addLawn(customerId, { address_snapshot: JSON.stringify(HOME), staff_edits: JSON.stringify({ draft: { summary: REWORDED }, released: null }) });
      sendCustomerMessage.mockResolvedValue({ sent: false, code: 'BLOCKED', reason: 'synthetic refusal' });

      expect((await sendText(estimate.id, pick('lawn', lawn))).status).toBe(422);
      expect(await linkOf(estimate.id)).toBeUndefined();
      expect((await editsOf(lawn)).released).toBeNull();
    });

    test('an assessment that can no longer go on the estimate is refused before any text, and a malformed one too', async () => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      const theirs = await addLawn(await addCustomer());
      const archived = await addLawn(customerId, { status: 'archived' });
      for (const row of [theirs, archived, { id: randomUUID() }]) {
        expect(await sendText(estimate.id, pick('lawn', row))).toMatchObject({ status: 409, body: { code: 'PHOTO_ASSESSMENT_NOT_READY' } });
      }
      for (const photoAssessment of [true, null, { type: 'tree_shrub', id: archived.id }, { type: 'lawn', id: 'nope' }, { type: 'toString', id: archived.id }]) {
        expect(await sendText(estimate.id, { photoAssessment })).toMatchObject({ status: 400, body: { code: 'INVALID_PHOTO_ASSESSMENT' } });
      }
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect((await estimateNow(estimate.id)).status).toBe('draft');
    });

    test('a retry of a finished send answers from its receipt, even after the assessment is gone, and texts nobody again', async () => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      const lawn = await addLawn(customerId, { address_snapshot: JSON.stringify(HOME) });
      const attempt = { idempotencyKey: randomUUID(), ...pick('lawn', lawn) };
      expect((await sendText(estimate.id, attempt)).body.sent).toBe(true);
      await mockPg('lawn_diagnostics').where({ id: lawn.id }).update({ status: 'archived' });

      expect(await sendText(estimate.id, attempt)).toMatchObject({ status: 200, body: { replayed: true, photoAssessment: 'frozen' } });
      expect((await sendText(estimate.id, { ...attempt, photoAssessment: false })).status).toBe(409);
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    });

    // No idempotency key: an older caller's schedule. The choice still gets a receipt to ride on.
    test.each([['ticked', true], ['unticked', false]])('a send set for later carries the box as staff left it: %s', async (_name, ticked) => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      const lawn = await addLawn(customerId, { address_snapshot: JSON.stringify(HOME) });
      await attach('lawn', lawn.id, estimate.id);
      const later = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
      const scheduled = await sendText(estimate.id, { idempotencyKey: undefined, scheduledAt: later, photoAssessment: ticked && { type: 'lawn', id: lawn.id } });
      expect(scheduled.body).toMatchObject({ scheduled: true });

      // The scheduler claims the row, then runs the same send.
      await mockPg('estimates').where({ id: estimate.id }).update({ status: 'sending' });
      const { sendEstimateNow } = require('../routes/admin-estimates');
      expect((await sendEstimateNow(await estimateNow(estimate.id), 'sms', { callerPreClaimed: true })).sent).toBe(true);
      expect('photoAssessment' in (await page(estimate.token))).toBe(ticked);
    });

    test('scheduled again for the same time with no box shown, the earlier untick is not carried over', async () => {
      const customerId = await addCustomer();
      const estimate = await addDraft(customerId);
      const lawn = await addLawn(customerId, { address_snapshot: JSON.stringify(HOME) });
      await attach('lawn', lawn.id, estimate.id);
      const scheduledAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
      expect((await sendText(estimate.id, { scheduledAt, photoAssessment: false })).body).toMatchObject({ scheduled: true });
      expect((await sendText(estimate.id, { idempotencyKey: undefined, scheduledAt })).body).toMatchObject({ scheduled: true });

      await mockPg('estimates').where({ id: estimate.id }).update({ status: 'sending' });
      const { sendEstimateNow } = require('../routes/admin-estimates');
      expect((await sendEstimateNow(await estimateNow(estimate.id), 'sms', { callerPreClaimed: true })).sent).toBe(true);
      expect(await page(estimate.token)).toHaveProperty('photoAssessment');
    });
  });
});
