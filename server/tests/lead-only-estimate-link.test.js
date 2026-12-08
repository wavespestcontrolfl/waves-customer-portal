'use strict';

const express = require('express');
const http = require('http');

const mockDb = jest.fn();
mockDb.raw = jest.fn((sql) => sql);
const mockIsViewable = jest.fn(() => true);
const mockDeliverable = jest.fn(async () => true);
const mockShorten = jest.fn(async () => 'https://portal.wavespestcontrol.com/l/est9001');

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../routes/estimate-public', () => ({ isEstimateCustomerViewable: (...a) => mockIsViewable(...a) }));
jest.mock('../services/pricing-authority-gate', () => ({ estimateDeliverableUnderGate: (...a) => mockDeliverable(...a) }));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: (...a) => mockShorten(...a), invoiceShortCodePrefix: () => 'inv', existingShortUrlFor: jest.fn(async () => null), shortLinkBaseUrl: () => 'https://portal.wavespestcontrol.com' }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.techRole = 'admin';
    req.technicianId = 'admin-1';
    req.technician = { id: 'admin-1', role: 'admin' };
    next();
  },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const { findLatestOpenEstimateForLead, buildLeadEstimateLink, bearerLinkSendCheck } = require('../services/composer-customer-links');
const router = require('../routes/admin-communications');

function makeChain(result) {
  const q = {};
  const methods = ['where', 'whereNull', 'whereNotNull', 'whereIn', 'whereNot', 'whereRaw', 'andWhere', 'orWhere', 'orWhereIn', 'orWhereRaw', 'orderBy', 'offset', 'limit', 'select', 'modify', 'leftJoin'];
  for (const m of methods) {
    q[m] = jest.fn((arg) => { if (typeof arg === 'function') arg.call(q, q); return q; });
  }
  q.first = jest.fn(async () => (Array.isArray(result) ? result[0] : result));
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  return q;
}

describe('lead-only open estimate links', () => {
  let server;
  let base;

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/communications', router);
    server = http.createServer(app).listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`;
      done();
    });
  });
  afterAll((done) => { server.close(done); });

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsViewable.mockReturnValue(true);
    mockDeliverable.mockResolvedValue(true);
    mockShorten.mockResolvedValue('https://portal.wavespestcontrol.com/l/est9001');
  });

  test('findLatestOpenEstimateForLead requires explicit lead ownership, rejects shared-phone sibling estimates & conflicting ownership, and binds estimateId', async () => {
    const leadA = { id: '11111111-1111-4111-8111-111111111111', phone: '+19415550142', estimate_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
    const leadBId = '22222222-2222-4222-8222-222222222222';
    const estBId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    // Query-level check: shared-phone sibling estimate (owned by Lead B via leads.estimate_id,
    // empty JSON lead_id, newer created_at) must NEVER be matched or returned for Lead A.
    const sharedChain = makeChain([
      { id: estBId, token: 'tok-other-lead', status: 'sent', customer_id: null, customer_phone: '+19415550142', estimate_data: {} },
      { id: leadA.estimate_id, token: 'tok-lead-a', status: 'sent', customer_id: null, customer_phone: '+19415550142', estimate_data: {} },
    ]);
    mockDb.mockImplementation((table) => (table === 'estimates' ? sharedChain : makeChain([])));

    const found = await findLatestOpenEstimateForLead(leadA, '9415550142');
    expect(found.estimate.id).toBe(leadA.estimate_id);
    expect(sharedChain.whereNull).toHaveBeenCalledWith('customer_id');
    expect(sharedChain.whereIn).toHaveBeenCalledWith('status', ['sending', 'sent', 'viewed']);
    const rawSqls = [
      ...sharedChain.whereRaw.mock.calls.map((c) => String(c[0] || '')),
      ...sharedChain.orWhereRaw.mock.calls.map((c) => String(c[0] || '')),
    ];
    // No bare customer_phone fallback in query predicates
    expect(rawSqls.some((s) => /customer_phone/i.test(s))).toBe(false);
    // Explicit conflict guard against other live leads claiming the same estimate_id
    expect(rawSqls.some((s) => /NOT EXISTS\s*\(\s*SELECT 1 FROM leads other_lead/i.test(s))).toBe(true);
    expect(rawSqls.some((s) => /NULLIF\(estimate_data ->> 'lead_id', ''\) IS NULL OR estimate_data ->> 'lead_id' = \?/i.test(s))).toBe(true);

    // Conflicting ownership via lead_id, leadId, or estimatorEngine.leadId -> fail closed
    for (const badData of [{ lead_id: leadBId }, { leadId: leadBId }, { estimatorEngine: { leadId: leadBId } }]) {
      const conflictChain = makeChain([
        { id: leadA.estimate_id, token: 'tok-conflict', status: 'sent', customer_id: null, estimate_data: badData },
      ]);
      mockDb.mockImplementation((table) => (table === 'estimates' ? conflictChain : makeChain([])));
      expect((await findLatestOpenEstimateForLead(leadA, '9415550142')).estimate).toBeNull();
    }

    // Pinned estimateId: if requested ID is ineligible or not owned by this lead, refuse (never substitute another)
    const pinnedMissChain = makeChain({ id: estBId, token: 'tok-other-lead', status: 'sent', customer_id: null, estimate_data: {} });
    mockDb.mockImplementation((table) => (table === 'estimates' ? pinnedMissChain : makeChain([])));
    const pinnedRefused = await findLatestOpenEstimateForLead(leadA, '9415550142', { estimateId: estBId });
    expect(pinnedRefused.estimate).toBeNull();
    expect(pinnedMissChain.where).toHaveBeenCalledWith('id', estBId);

    // Fails closed when pricing-authority gate blocks unverified estimate
    const validChain = makeChain([{ id: leadA.estimate_id, token: 'tok-lead-a', status: 'sent', customer_id: null, service_type: 'pest' }]);
    mockDb.mockImplementation((table) => (table === 'estimates' ? validChain : makeChain([])));
    mockDeliverable.mockResolvedValueOnce(false);
    const blocked = await buildLeadEstimateLink(leadA, '9415550142');
    expect(blocked.url).toBeNull();
    expect(blocked.reason).toContain('engine-verified');

    // Fails closed when estimate is not customer-viewable (expired)
    mockIsViewable.mockReturnValueOnce(false);
    const expired = await buildLeadEstimateLink(leadA, '9415550142');
    expect(expired.url).toBeNull();

    // Fails closed on US vs international 10-digit suffix collision even when estimate lacks customer_phone
    const intlLead = { id: '44444444-4444-4444-8444-444444444444', phone: '+529415550142', estimate_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
    mockDb.mockImplementation((table) => (table === 'estimates'
      ? makeChain([{ id: intlLead.estimate_id, token: 'tok-intl', status: 'sent', customer_id: null, customer_phone: null }])
      : makeChain([])));
    const collision = await buildLeadEstimateLink(intlLead, '9415550142', { rawPhone: '+19415550142' });
    expect(collision.url).toBeNull();
  });

  test('POST /customer-link kind=estimate binds estimateId for customer & lead paths, refuses multiple leads (409) and stale customerId (404)', async () => {
    const leadId = '11111111-1111-4111-8111-111111111111';
    const estId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const otherEstId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    let lastEstChain = null;
    mockDb.mockImplementation((table) => {
      if (table === 'customers') return makeChain([]);
      if (table === 'leads') return makeChain([{ id: leadId, first_name: 'Pat', phone: '+19415550142', status: 'contacted', converted_at: null, estimate_id: estId }]);
      if (table === 'estimates') {
        lastEstChain = makeChain({ id: estId, token: 'tok-abc12345', status: 'sent', customer_id: null, service_type: 'pest' });
        return lastEstChain;
      }
      return makeChain([]);
    });

    const okRes = await fetch(`${base}/api/admin/communications/customer-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'estimate', phone: '+19415550142', leadId, estimateId: estId }),
    });
    expect(okRes.status).toBe(200);
    expect(lastEstChain.where).toHaveBeenCalledWith('id', estId);
    expect(await okRes.json()).toMatchObject({
      kind: 'estimate',
      url: 'portal.wavespestcontrol.com/l/est9001',
      leadId,
      firstName: 'Pat',
      estimate: { id: estId },
    });

    // Invalid estimateId shape or wrong kind MUST 400
    const badEstIdRes = await fetch(`${base}/api/admin/communications/customer-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'estimate', phone: '+19415550142', estimateId: 'not-a-uuid' }),
    });
    expect(badEstIdRes.status).toBe(400);

    // Customer path with pinned estimateId that is no longer eligible MUST 404 (never silently pick a newer estimate)
    const custId = '33333333-3333-4333-8333-333333333333';
    let custEstChain = null;
    mockDb.mockImplementation((table) => {
      if (table === 'customers') return makeChain([{ id: custId, first_name: 'Jane', phone: '+19415550142', account_id: null }]);
      if (table === 'estimates') {
        custEstChain = makeChain(null);
        return custEstChain;
      }
      return makeChain([]);
    });
    const stalePinnedCustRes = await fetch(`${base}/api/admin/communications/customer-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'estimate', phone: '+19415550142', customerId: custId, estimateId: otherEstId }),
    });
    expect(stalePinnedCustRes.status).toBe(404);
    expect(custEstChain.where).toHaveBeenCalledWith({ id: otherEstId });

    // Stale explicit customerId MUST 404 (never silently fall back to lead)
    mockDb.mockImplementation((table) => {
      if (table === 'customers') return makeChain([]);
      if (table === 'leads') return makeChain([{ id: leadId, first_name: 'Pat', phone: '+19415550142', status: 'contacted', converted_at: null, estimate_id: estId }]);
      return makeChain([]);
    });
    const staleCustomerRes = await fetch(`${base}/api/admin/communications/customer-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'estimate', phone: '+19415550142', customerId: '22222222-2222-4222-8222-222222222222' }),
    });
    expect(staleCustomerRes.status).toBe(404);

    // International lead sharing last 10 digits with US caller MUST 404 (no bearer link minted)
    const intlLeadId = '44444444-4444-4444-8444-444444444444';
    const intlEstId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    mockDb.mockImplementation((table) => {
      if (table === 'customers') return makeChain([]);
      if (table === 'leads') return makeChain([{ id: intlLeadId, first_name: 'Carlos', phone: '+529415550142', status: 'contacted', converted_at: null, estimate_id: intlEstId }]);
      if (table === 'estimates') return makeChain([{ id: intlEstId, token: 'tok-intl', status: 'sent', customer_id: null, customer_phone: null }]);
      return makeChain([]);
    });
    const intlCollisionRes = await fetch(`${base}/api/admin/communications/customer-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'estimate', phone: '+19415550142' }),
    });
    expect(intlCollisionRes.status).toBe(404);

    // Explicit leadId MUST resolve the selected lead FIRST even when a customer shares the same phone
    // (never silently return the customer account's estimate for the lead!), and both leadId+customerId MUST 400.
    const sharedCustId = '55555555-5555-4555-8555-555555555555';
    const leadEstId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    mockDb.mockImplementation((table) => {
      if (table === 'customers') return makeChain([{ id: sharedCustId, first_name: 'Existing', phone: '+19415550142', account_id: null }]);
      if (table === 'leads') return makeChain([{ id: leadId, first_name: 'Pat', phone: '+19415550142', status: 'contacted', converted_at: null, estimate_id: leadEstId }]);
      if (table === 'estimates') return makeChain([{ id: leadEstId, token: 'tok-lead-own', status: 'sent', customer_id: null, service_type: 'pest' }]);
      return makeChain([]);
    });
    const explicitLeadRes = await fetch(`${base}/api/admin/communications/customer-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'estimate', phone: '+19415550142', leadId }),
    });
    expect(explicitLeadRes.status).toBe(200);
    expect(await explicitLeadRes.json()).toMatchObject({ leadId, estimate: { id: leadEstId } });

    const conflictBothRes = await fetch(`${base}/api/admin/communications/customer-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'estimate', phone: '+19415550142', leadId, customerId: sharedCustId }),
    });
    expect(conflictBothRes.status).toBe(400);

    // Multiple open leads on same phone MUST 409
    mockDb.mockImplementation((table) => {
      if (table === 'customers') return makeChain([]);
      if (table === 'leads') {
        return makeChain([
          { id: leadId, first_name: 'Pat', phone: '+19415550142', status: 'new', converted_at: null, estimate_id: null },
          { id: '33333333-3333-4333-8333-333333333333', first_name: 'Sam', phone: '+19415550142', status: 'new', converted_at: null, estimate_id: null },
        ]);
      }
      return makeChain([]);
    });
    const multiLeadRes = await fetch(`${base}/api/admin/communications/customer-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'estimate', phone: '+19415550142' }),
    });
    expect(multiLeadRes.status).toBe(409);
  });

  test('bearerLinkSendCheck re-validates lead-only estimate links with pricing_authority columns and returns estimateLeadId', async () => {
    const leadId = '11111111-1111-4111-8111-111111111111';
    const estId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const token = 'tok_lead_est_9876543210';
    const body = `You can view your estimate here: portal.wavespestcontrol.com/estimate/${token}`;
    let lastEstChain = null;
    const wireLeadEst = ({
      lead = { id: leadId, phone: '+19415550142', status: 'contacted', converted_at: null, estimate_id: estId },
      est = { id: estId, token, customer_id: null, customer_phone: null, status: 'sent', archived_at: null, expires_at: null, pricing_authority: 'SERVER', price_locked_at: null, estimate_group_id: null, estimate_data: {} },
    } = {}) => {
      mockDb.mockImplementation((table) => {
        if (table === 'estimates') { lastEstChain = makeChain(est); return lastEstChain; }
        if (table === 'leads') return makeChain(lead ? [lead] : []);
        if (table === 'customers') return makeChain([]);
        return makeChain([]);
      });
    };

    // Loads full estimate row (including pricing_authority, price_locked_at, estimate_group_id)
    // and passes real rowPassesGatedSendAuthority under GATE_SEND_REQUIRES_SERVER_PRICING=true.
    const realGate = jest.requireActual('../services/pricing-authority-gate');
    mockDeliverable.mockImplementationOnce(async (_conn, row) => realGate.rowPassesGatedSendAuthority(row));
    wireLeadEst();
    expect(await bearerLinkSendCheck(body, '9415550142', { usDestination: true, expectedLeadId: leadId })).toEqual({ ok: true, estimateLeadId: leadId });
    expect(lastEstChain.first).toHaveBeenCalledWith('*');

    // Unverified CLIENT_FALLBACK row fails real authority verdict at send time
    mockDeliverable.mockImplementationOnce(async (_conn, row) => realGate.rowPassesGatedSendAuthority(row));
    wireLeadEst({ est: { id: estId, token, customer_id: null, customer_phone: null, status: 'sent', archived_at: null, expires_at: null, pricing_authority: 'CLIENT_FALLBACK', estimate_data: {} } });
    const unverified = await bearerLinkSendCheck(body, '9415550142', { usDestination: true });
    expect(unverified.ok).toBe(false);
    expect(unverified.error).toMatch(/engine-verified price/i);

    wireLeadEst();
    const wrongPhone = await bearerLinkSendCheck(body, '9415559999', { usDestination: true });
    expect(wrongPhone.ok).toBe(false);
    expect(wrongPhone.error).toMatch(/different recipient/i);

    wireLeadEst();
    const nonUs = await bearerLinkSendCheck(body, '9415550142', { usDestination: false });
    expect(nonUs.ok).toBe(false);

    wireLeadEst({ lead: { id: leadId, phone: '+19415550142', status: 'won', converted_at: '2026-12-08T00:00:00Z', estimate_id: estId } });
    const closedLead = await bearerLinkSendCheck(body, '9415550142', { usDestination: true });
    expect(closedLead.ok).toBe(false);
    expect(closedLead.error).toMatch(/converted or closed/i);
  });
});
