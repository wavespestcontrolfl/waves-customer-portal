/**
 * POST /requests under a saved-property selection (GATE_APP_PROPERTY_SCOPE):
 * the re-service guard steps aside for a SECONDARY selection and the ticket
 * persists / surfaces / dedupes on the server-validated property.
 */
jest.mock('express-rate-limit', () => () => (_req, _res, next) => next());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn().mockResolvedValue({ id: 'n' }) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn().mockResolvedValue({ sent: false }) }));
jest.mock('../services/sms-template-renderer', () => ({ renderRequiredSmsTemplate: jest.fn().mockResolvedValue('body') }));
jest.mock('../services/account-membership-email', () => ({ sendRequestReceived: jest.fn(async () => ({ sent: false })), sendAccountMembershipEmail: jest.fn(), scheduleAccountMembershipEmail: jest.fn() }));
jest.mock('../services/cancellation-processor', () => ({ processCancellationRequest: jest.fn(), PORTAL_CANCEL_REASON_PREFIX: 'portal:' }));
jest.mock('../services/cancellation-confirmations', () => ({ sendCancellationConfirmations: jest.fn() }));
jest.mock('../services/cancellation-eligibility', () => ({ hasCancellableWork: jest.fn().mockResolvedValue(false) }));
jest.mock('../services/cancellation-resolution', () => ({ cancelFlowV2Enabled: () => false, previewCancellationResolution: jest.fn(), openCancellationCase: jest.fn() }));
jest.mock('../services/cancellation-resolution/reason-codes', () => ({ REASON_CODE_VALUES: ['other'] }));
jest.mock('../services/cancellation-resolution/resolve', () => ({ situationalHardStop: jest.fn(() => null) }));
jest.mock('../services/messaging/gsm-normalize', () => ({ gsmSafeName: (s) => s }));
jest.mock('../services/reservice-link', () => ({ reserviceStreamlineAccess: jest.fn(async () => ({ token: 'tok-reservice', lanes: ['pest'] })) }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => true) }));
jest.mock('../services/customer-photo-id-evidence', () => ({ requestPhotoIdEvidence: jest.fn() }));
jest.mock('../services/account-properties', () => {
  const actual = jest.requireActual('../services/account-properties');
  return { ...actual, resolveSessionScope: jest.fn(async () => global.__SCOPE__) };
});
jest.mock('../middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.customer = { id: 'cust-1', first_name: 'Jordan', last_name: 'Rivera', active: true }; req.customerId = 'cust-1';
    if (global.__REQ_PROPERTY__) { req.property = global.__REQ_PROPERTY__; req.propertyId = global.__REQ_PROPERTY__.id; }
    next();
  },
  authenticateAllowInactive: (req, _res, next) => {
    req.customer = { id: 'cust-1', first_name: 'Jordan', last_name: 'Rivera', active: true }; req.customerId = 'cust-1';
    if (global.__REQ_PROPERTY__) { req.property = global.__REQ_PROPERTY__; req.propertyId = global.__REQ_PROPERTY__.id; }
    next();
  },
}));

const express = require('express');
const db = require('../models/db');
const { notifyAdmin } = require('../services/notification-service');
const router = require('../routes/requests');

const SECONDARY = { customerId: 'cust-1', enabled: true, multi: true, scoped: true, property: { id: 'prop-b', is_primary: false, label: null, address_line1: '418 Oak Ave', address_line2: null, city: 'Bradenton', state: 'FL', zip: '34205' } };
const PRIMARY = { customerId: 'cust-1', enabled: true, multi: true, scoped: true, property: { id: 'prop-a', is_primary: true, label: 'Primary', address_line1: '1200 Palm Row Ct', address_line2: null, city: 'Parrish', state: 'FL', zip: '34219' } };

function chain(rows, log) {
  const c = {};
  for (const m of ['where', 'whereRaw', 'whereIn', 'whereNull', 'orWhere', 'orderBy', 'select', 'limit', 'offset']) {
    c[m] = jest.fn((...args) => { log.push([m, ...args]); if (typeof args[0] === 'function') args[0].call(c, c); return c; });
  }
  c.first = jest.fn(async () => rows[0]);
  c.insert = jest.fn((payload) => { log.push(['insert', payload]); return { returning: jest.fn(async () => [{ id: 'req-1', ...payload, created_at: new Date() }]) }; });
  c.count = jest.fn(() => c);
  c.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
  return c;
}

let server; let baseUrl; let log;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/requests', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  server = app.listen(0, '127.0.0.1', () => { baseUrl = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { server.close(done); });
beforeEach(() => {
  jest.clearAllMocks();
  log = [];
  process.env.GATE_RESERVICE_STREAMLINE = 'true';
  db.mockImplementation((table) => {
    if (table === 'service_requests') return chain([], log);
    return chain([], log);
  });
});

async function post(body) {
  const res = await fetch(`${baseUrl}/api/requests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, body: json || {} };
}

test('a covered pest issue under a SECONDARY selection files as a ticket that names its house, dedupes per property, and tells staff', async () => {
  global.__SCOPE__ = SECONDARY;
  const res = await post({ category: 'pest_issue', subject: 'Ants in the kitchen', description: 'Trail along the counter' });
  expect(res.status).toBe(201);
  expect(res.body.code).not.toBe('use_reservice_picker');
  const insert = log.find((e) => e[0] === 'insert');
  expect(insert).toBeTruthy();
  const meta = JSON.parse(insert[1].metadata);
  expect(meta.propertyId).toBe('prop-b');
  expect(meta.property).toMatchObject({ id: 'prop-b', isPrimary: false, address: '418 Oak Ave, Bradenton, FL 34205' });
  const dedupe = log.find((e) => e[0] === 'whereRaw');
  expect(dedupe[1]).toMatch(/metadata->>'propertyId'/);
  expect(dedupe[2]).toEqual(['prop-b']);
  const [, alertTitle, alertWhy, alertOpts] = notifyAdmin.mock.calls[0];
  expect(alertTitle).toMatch(/^Customers — answer .+ pest issue request$/);
  expect(alertWhy).toBe('Trail along the counter');
  expect(alertOpts.detail).toMatch(/Property: 418 Oak Ave, Bradenton, FL 34205 \(not the primary address\)/);
  expect(notifyAdmin.mock.calls[0][3].metadata).toMatchObject({ propertyId: 'prop-b', propertyAddress: '418 Oak Ave, Bradenton, FL 34205' });
});

test('a resolver failure keeps the middleware-validated SECONDARY binding: no picker steer, the ticket still names its house (uncapped codex r1n P1)', async () => {
  const { resolveSessionScope } = require('../services/account-properties');
  resolveSessionScope.mockRejectedValueOnce(new Error('connection reset'));
  global.__REQ_PROPERTY__ = { ...SECONDARY.property, customer_id: 'cust-1' };
  try {
    const res = await post({ category: 'pest_issue', subject: 'Ants in the kitchen', description: 'Trail along the counter' });
    expect(res.status).toBe(201);
    expect(res.body.code).not.toBe('use_reservice_picker');
    const insert = log.find((e) => e[0] === 'insert');
    expect(JSON.parse(insert[1].metadata)).toMatchObject({ propertyId: 'prop-b', property: { id: 'prop-b', isPrimary: false } });
    expect(log.find((e) => e[0] === 'whereRaw')[2]).toEqual(['prop-b']);
  } finally { global.__REQ_PROPERTY__ = null; }
});

test('a resolver failure on a claim-less session keeps today\'s path (no binding to keep)', async () => {
  const { resolveSessionScope } = require('../services/account-properties');
  resolveSessionScope.mockRejectedValueOnce(new Error('connection reset'));
  const res = await post({ category: 'pest_issue', subject: 'Ants in the kitchen' });
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('use_reservice_picker');
});

test('expectedPropertyId pins the house the customer saw: a mismatch with the resolved scope is refused (409 property_selection_stale), a match files (uncapped codex r1o P1)', async () => {
  global.__SCOPE__ = PRIMARY; // the selected secondary was retired → middleware fell back to the primary
  const stale = await post({ category: 'schedule_change', subject: 'Move Friday', description: 'Any day next week', expectedPropertyId: 'prop-b' });
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('property_selection_stale');
  expect(log.find((e) => e[0] === 'insert')).toBeUndefined();
  global.__SCOPE__ = SECONDARY;
  const ok = await post({ category: 'schedule_change', subject: 'Move Friday', description: 'Any day next week', expectedPropertyId: 'prop-b' });
  expect(ok.status).toBe(201);
  expect(JSON.parse(log.find((e) => e[0] === 'insert')[1].metadata).propertyId).toBe('prop-b');
});

test('a single-home session (gate on, scoped=false) pins its one property and still files (uncapped codex r1p P1)', async () => {
  global.__SCOPE__ = { customerId: 'cust-1', enabled: true, multi: false, scoped: false, property: PRIMARY.property };
  const ok = await post({ category: 'schedule_change', subject: 'Move Friday', description: 'Any day next week', expectedPropertyId: 'prop-a' });
  expect(ok.status).toBe(201);
  const insert = log.find((e) => e[0] === 'insert');
  expect(insert).toBeTruthy();
  // Unscoped: no property stamp, only the writer's mark (the tech Visit Brief reads it). No `flow` = a typed request.
  expect(JSON.parse(insert[1].metadata)).toEqual({ writer: 'portal_form' });
});

test('a request is marked portal_form unless it names one of the portal\'s generated pricing flows', async () => {
  global.__SCOPE__ = { customerId: 'cust-1', enabled: true, multi: false, scoped: false, property: PRIMARY.property };
  const marks = [];
  for (const extra of [{ urgency: 'routine' }, {}, { flow: 'pricing_assistant' }, { flow: 'tier_explorer' }]) {
    const ok = await post({ category: 'schedule_change', subject: 'Move Friday', description: 'Any day next week', ...extra });
    expect(ok.status).toBe(201);
    marks.push(JSON.parse(log.filter((e) => e[0] === 'insert').pop()[1].metadata).writer);
  }
  expect(marks).toEqual(['portal_form', 'portal_form', 'portal_flow', 'portal_flow']);
  const bad = await post({ category: 'schedule_change', subject: 'Move Friday', description: 'x', flow: 'something_else' });
  expect(bad.status).toBe(400);
});

test('the same covered issue under the PRIMARY selection is still steered to the re-service picker', async () => {
  global.__SCOPE__ = PRIMARY;
  const res = await post({ category: 'pest_issue', subject: 'Ants in the kitchen' });
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('use_reservice_picker');
  expect(log.find((e) => e[0] === 'insert')).toBeUndefined();
});

// Owner 2027-01-01: the lawn plan covers fire ants, so a lawn plan customer who picks the pest box books too.
test.each([[['lawn'], 409], [['pest', 'lawn'], 409], [[], 201]])('fire ants in the yard filed as a pest issue, plan %j → %i', async (lanes, status) => {
  global.__SCOPE__ = PRIMARY;
  require('../services/reservice-link').reserviceStreamlineAccess.mockResolvedValueOnce({ token: 'tok-reservice', lanes });
  const res = await post({ category: 'pest_issue', subject: 'Fire ants are back', description: 'Lots of mounds', locationOnProperty: 'front_yard' });
  expect(res.status).toBe(status);
});

test('Photo ID handoff copies saved evidence and keeps the durable source alongside property metadata', async () => {
  global.__SCOPE__ = SECONDARY;
  const { requestPhotoIdEvidence } = require('../services/customer-photo-id-evidence');
  const source = { type: 'pest', id: '11111111-1111-4111-8111-111111111111', photoIds: ['22222222-2222-4222-8222-222222222222'] };
  const saved = 'data:image/jpeg;base64,/9j/2w==';
  requestPhotoIdEvidence.mockResolvedValueOnce({ photos: [saved] });
  const res = await post({ category: 'other', subject: 'Photo ID follow-up', photoIdSource: source });
  expect(res.status).toBe(201);
  const insert = log.find((e) => e[0] === 'insert')[1];
  expect(JSON.parse(insert.photos)).toEqual([saved]);
  expect(JSON.parse(insert.metadata)).toMatchObject({ propertyId: 'prop-b', photoIdSource: source });
});

test.each([404, 409, 503])('an unavailable Photo ID source (%s) never files a request without its evidence', async (status) => {
  global.__SCOPE__ = SECONDARY;
  const { requestPhotoIdEvidence } = require('../services/customer-photo-id-evidence');
  requestPhotoIdEvidence.mockResolvedValueOnce({ status, error: 'Saved evidence unavailable' });
  const res = await post({ category: 'other', subject: 'Photo follow-up', photoIdSource: { type: 'pest', id: '11111111-1111-4111-8111-111111111111' } });
  expect(res.status).toBe(status);
  expect(log.find((e) => e[0] === 'insert')).toBeUndefined();
  expect(notifyAdmin).not.toHaveBeenCalled();
});

test('an already-filed Photo ID retry succeeds without reading photo storage again', async () => {
  global.__SCOPE__ = SECONDARY;
  const { requestPhotoIdEvidence } = require('../services/customer-photo-id-evidence');
  db.mockImplementation(() => chain([{ id: 'existing-request', category: 'other', photos: ['data:image/jpeg;base64,saved'] }], log));
  const res = await post({ category: 'other', subject: 'Photo follow-up', photoIdSource: { type: 'pest', id: '11111111-1111-4111-8111-111111111111' } });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ deduped: true, request: { id: 'existing-request', photoCount: 1 } });
  expect(requestPhotoIdEvidence).not.toHaveBeenCalled();
  expect(notifyAdmin).not.toHaveBeenCalled();
});

test.each([false, true])('missing original photo rows require a replacement (attached=%s)', async (attached) => {
  global.__SCOPE__ = SECONDARY;
  const { requestPhotoIdEvidence } = require('../services/customer-photo-id-evidence');
  requestPhotoIdEvidence.mockResolvedValueOnce({ photos: [], missingPhotos: true });
  const res = await post({ category: 'other', subject: 'Photo follow-up', photos: attached ? ['data:image/jpeg;base64,/9j/2w=='] : [], photoIdSource: { type: 'pest', id: '11111111-1111-4111-8111-111111111111' } });
  expect(res.status).toBe(attached ? 201 : 409);
  expect(log.some((e) => e[0] === 'insert')).toBe(attached);
});

test('combined new and saved attachments still obey the shared photo cap', async () => {
  global.__SCOPE__ = SECONDARY;
  const { requestPhotoIdEvidence } = require('../services/customer-photo-id-evidence');
  const photo = 'data:image/jpeg;base64,/9j/2w==';
  requestPhotoIdEvidence.mockResolvedValueOnce({ photos: [photo] });
  const res = await post({ category: 'other', subject: 'Photo follow-up', photos: [photo, photo, photo], photoIdSource: { type: 'pest', id: '11111111-1111-4111-8111-111111111111' } });
  expect(res.status).toBe(400);
  expect(log.find((e) => e[0] === 'insert')).toBeUndefined();
});

test('Photo ID scope failure refuses the request even with a validated property claim fallback', async () => {
  const { resolveSessionScope } = require('../services/account-properties');
  const { requestPhotoIdEvidence } = require('../services/customer-photo-id-evidence');
  resolveSessionScope.mockRejectedValueOnce(new Error('scope unavailable'));
  global.__REQ_PROPERTY__ = { ...SECONDARY.property, customer_id: 'cust-1' };
  try {
    const res = await post({ category: 'other', subject: 'Photo follow-up', photoIdSource: { type: 'pest', id: '11111111-1111-4111-8111-111111111111' } });
    expect(res.status).toBe(500);
    expect(requestPhotoIdEvidence).not.toHaveBeenCalled();
    expect(log.find((e) => e[0] === 'insert')).toBeUndefined();
    expect(notifyAdmin).not.toHaveBeenCalled();
  } finally { global.__REQ_PROPERTY__ = null; }
});
