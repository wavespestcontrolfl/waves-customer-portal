// Technician reach is an allow-list behind GATE_STAFF_DEFAULT_DENY (owner
// 2026-10-02). Enforced inside adminAuthenticate, the chokepoint every staff
// route shares, so a router that forgot requireAdmin is still closed.
//
// Gate ON: a technician gets 403 TECHNICIAN_SCOPE on any route off the list,
// before the handler runs; admins are untouched. Gate OFF: nothing is denied
// and a would-deny line is logged once per route shape.
jest.mock('../models/db', () => jest.fn());
jest.mock('../config', () => ({ jwt: { secret: 'test-secret' } }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
let mockGateOn = false;
jest.mock('../config/feature-gates', () => ({ isEnabled: (g) => (g === 'staffDefaultDeny' ? mockGateOn : false), adminMfaLive: () => false, adminMfaEnforceLive: () => false }));

const jwt = require('jsonwebtoken');
const express = require('express');
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const scope = require('../middleware/technician-scope');

const tokenFor = (id) => `Bearer ${jwt.sign({ technicianId: id, type: 'access', tokenVersion: 1 }, 'test-secret')}`;
const TECH = { id: 'tech-1', employment_status: 'active', role: 'technician', auth_token_version: 1 };
const ADMIN = { id: 'admin-1', employment_status: 'active', role: 'admin', auth_token_version: 1 };

function mockStaff(rows) {
  db.mockImplementation(() => ({ where: jest.fn(({ id }) => ({ first: jest.fn(async () => rows.find((r) => r.id === id) || null) })) }));
}

// A miniature staff surface shaped like the real one: a router that forgot
// requireAdmin, mounted under /api/admin.
function withServer(fn) {
  const app = express();
  const forgotten = express.Router();
  forgotten.use(adminAuthenticate, requireTechOrAdmin);
  forgotten.get('/', (_req, res) => res.json({ ok: 'listed' }));
  forgotten.post('/:id/verify', (_req, res) => res.json({ ok: 'verified' }));
  app.use('/api/admin/kb', forgotten);
  const sched = express.Router();
  sched.use(adminAuthenticate, requireTechOrAdmin);
  sched.get('/week', (_req, res) => res.json({ ok: 'week' }));
  app.use('/api/admin/schedule', sched);
  const rec = express.Router();
  rec.use(adminAuthenticate, requireTechOrAdmin);
  rec.get('/recordings', (_req, res) => res.json({ ok: 'recordings' }));
  rec.get('/commitments/open', (_req, res) => res.json({ ok: 'promises' }));
  app.use('/api/admin/call-recordings', rec);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  return fn(base).finally(() => new Promise((r) => server.close(r)));
}

const call = (base, auth, method, path) => fetch(`${base}${path}`, { method, headers: { Authorization: auth } });

beforeEach(() => {
  jest.clearAllMocks();
  scope._shadowLoggedForTests.clear();
  mockStaff([TECH, ADMIN]);
});

describe('matcher', () => {
  test('Can use office messages opens the Messages work and nothing the owner kept', () => {
    const ID = '11111111-2222-4333-8444-555555555555';
    const on = { officeMessages: true };
    for (const [method, path] of [
      ['POST', '/api/admin/communications/call'], ['POST', '/api/admin/communications/conversations/triage'],
      ['GET', '/api/ai/admin/calls'], ['GET', `/api/admin/call-recordings/audio/${ID}`], ['GET', `/api/admin/call-recordings/calls/${ID}/intelligence`],
      ['GET', '/api/admin/voicemail/summary'], ['DELETE', `/api/admin/voicemail/${ID}/done`],
      ['GET', '/api/admin/portal-inbox'], ['POST', '/api/admin/portal-inbox/reply'], ['PATCH', `/api/admin/requests/${ID}`],
      ['PUT', `/api/ai/admin/escalations/${ID}`], ['PUT', `/api/admin/notifications/${ID}/done`], ['GET', '/api/admin/leads/followup-queue'], ['POST', '/api/admin/leads/followup-queue/dismiss'],
    ]) {
      expect([path, scope.technicianMayReach(method, path), scope.technicianMayReach(method, path, on)]).toEqual([path, false, true]);
    }
    for (const [method, path] of [
      ['POST', '/api/admin/communications/block-number'], ['GET', '/api/admin/email/inbox'], ['PUT', '/api/admin/sms-templates/welcome'],
      ['GET', '/api/admin/call-recordings/stats'], ['POST', '/api/admin/call-recordings/process/CA1'],
      ['POST', '/api/admin/portal-inbox/close-older'], ['GET', '/api/admin/leads'], ['GET', '/api/admin/requests'], ['GET', '/api/admin/triage'],
    ]) expect([path, scope.technicianMayReach(method, path, on)]).toEqual([path, false]);
  });

  test.each([
    ['GET', '/api/admin/schedule/week', true],
    ['POST', '/api/admin/schedule/11111111-2222-4333-8444-555555555555/update-details', true],
    ['GET', '/api/admin/kb', true],
    // Schedule > Reports, every customer's past reports, read-only (owner 2026-12-20).
    ['GET', '/api/admin/report-archive', true],
    ['POST', '/api/admin/report-archive', false],
    ['GET', '/api/admin/report-archive/anything', false],
    // /knowledge/queries matches the read pattern but the route itself is requireAdmin.
    ['GET', '/api/admin/kb/11111111-2222-4333-8444-555555555555', true],
    ['POST', '/api/admin/kb', false],
    ['POST', '/api/admin/kb/11111111-2222-4333-8444-555555555555/verify', false],
    ['GET', '/api/admin/call-recordings/recordings', false],
    ['GET', '/api/admin/call-recordings/commitments/open', true],
    ['GET', '/api/admin/communications/log', true],
    ['GET', '/api/admin/communications/compliance-export', false],
    ['POST', '/api/admin/communications/call', false],
    ['POST', '/api/admin/communications/sms', true],
    ['GET', '/api/admin/communications/agent-draft', true],
    ['GET', '/api/dispatch/jobs', true],
    ['POST', '/api/admin/review-requests/trigger', true],
    ['GET', '/api/admin/reviews/send-time-preview', true],
    ['GET', '/api/admin/reviews', false],
    ['GET', '/api/admin/estimates/11111111-2222-4333-8444-555555555555/schedule-source', false],
    ['POST', '/api/admin/estimator/property-lookup/verify', false],
    ['GET', '/api/admin/review-requests', false],
    ['GET', '/api/dispatch/routes', false],
    ['GET', '/api/dispatch/insights', false],
    ['GET', '/api/admin/equipment-systems/calibrations', true],
    ['PUT', '/api/admin/equipment-systems/calibrations/1/verify', false],
    ['GET', '/api/admin/inventory', true],
    ['POST', '/api/admin/inventory/1/adjust', false],
    // Owner 2026-10-03 "narrow": stock and field reads stay; vendor, price and
    // purchasing reads, job costs and invoice void are off the list.
    ['GET', '/api/admin/inventory/stats', true],
    ['GET', '/api/admin/inventory/waveguard-forecast', true],
    ['GET', '/api/admin/inventory/restock-requests', true],
    ['POST', '/api/admin/inventory/waveguard-forecast/11111111-2222-4333-8444-555555555555/restock-request', true],
    ['GET', '/api/admin/inventory/vendors', false],
    ['GET', '/api/admin/inventory/price-history/11111111-2222-4333-8444-555555555555', false],
    ['GET', '/api/admin/inventory/price-sync/vendors', false],
    ['GET', '/api/admin/inventory/price-sync/review-queue', false],
    ['GET', '/api/admin/inventory/approvals', false],
    ['GET', '/api/admin/inventory/scrape-jobs', false],
    ['GET', '/api/admin/inventory/aliases', false],
    ['GET', '/api/admin/inventory/service-usage', false],
    ['GET', '/api/admin/inventory/protocol-health', false],
    ['GET', '/api/admin/inventory/11111111-2222-4333-8444-555555555555/movements', false],
    ['GET', '/api/admin/inventory/restock-requests/11111111-2222-4333-8444-555555555555/order-evidence', false],
    ['GET', '/api/admin/inventory/unit-review', false],
    ['GET', '/api/admin/inventory/reorder-suggestions', false],
    ['GET', '/api/admin/job-costs', false],
    ['POST', '/api/admin/job-costs/recalc/11111111-2222-4333-8444-555555555555', false],
    ['POST', '/api/admin/invoices/11111111-2222-4333-8444-555555555555/void', true],
    ['POST', '/api/admin/invoices/11111111-2222-4333-8444-555555555555/record-payment', true],
    ['GET', '/api/admin/invoices/11111111-2222-4333-8444-555555555555/zelle', true],
    ['POST', '/api/admin/invoices/11111111-2222-4333-8444-555555555555/undo-payment', true],
    ['POST', '/api/admin/invoices/11111111-2222-4333-8444-555555555555/check-photo', true],
    ['POST', '/api/admin/invoices/11111111-2222-4333-8444-555555555555/send', false],
    ['POST', '/api/admin/invoices/11111111-2222-4333-8444-555555555555/charge-card', true],
    ['GET', '/api/admin/invoices/11111111-2222-4333-8444-555555555555', true],
    ['GET', '/api/admin/dashboard', false],
    ['GET', '/api/ai/admin/calls', false],
    ['GET', '/api/tech/timetracking/entries', true],
    ['POST', '/api/admin/timesheets/approve', false],
    // The dispute router is admin-only and no technician screen offers it (owner 2026-11-04, D5 A).
    ['POST', '/api/admin/timesheets/dispute', false],
    // Quick Links (owner 2026-12-21, reverses 2026-11-04): own customers only, judged in services/tech-quick-links.js.
    ['POST', '/api/admin/communications/reschedule-link', true],
    ['POST', '/api/admin/communications/reservice-link', true],
    ['POST', '/api/admin/communications/moving-link', true],
    ['POST', '/api/admin/communications/customer-link', true],
    ['GET', '/api/admin/communications/customer-link', false],
    // Kept although the router refuses them today: card on file goes live behind a gate (#7587).
    ['POST', '/api/admin/invoices/11111111-2222-4333-8444-555555555555/charge-card-quote', true],
    // A technician's own hours (GET /my-hours) ride the own-timesheet entry.
    ['GET', '/api/tech/timetracking/my-hours', true],
    ['GET', '/api/admin/auth/me', true],
    ['POST', '/api/admin/auth/logout', true],
    ['POST', '/api/admin/auth/logout-all', true],
    ['GET', '/api/admin/sms-templates/issues', false],
    ['GET', '/api/admin/sms-templates/ISSUES', false],
    ['GET', '/api/admin/sms-templates/Issues', false],
    ['GET', '/api/admin/sms-templates/welcome', true],
    ['GET', '/api/admin/feature-flags', true],
    ['GET', '/api/admin/drafts', false],
    ['GET', '/api/admin/drafts/stats', true], // matches the single-draft shape; the router's requireAdmin still wins
    ['GET', '/api/admin/drafts/11111111-2222-4333-8444-555555555555', true],
    ['POST', '/api/stripe/terminal/handoff', true],
    ['POST', '/api/admin/consultations/11111111-2222-4333-8444-555555555555/outcome', true],
    ['GET', '/api/admin/consultations/11111111-2222-4333-8444-555555555555/estimate', true],
    ['POST', '/api/admin/consultations/11111111-2222-4333-8444-555555555555/estimate', false],
    ['GET', '/api/admin/consultations/stats', false],
    ['POST', '/api/stripe/terminal/capture', false],
    ['GET', '/api/admin/lawn-assessment/customers', true],
    ['POST', '/api/admin/lawn-assessment/assess', true],
    ['GET', '/api/admin/lawn-assessment/history/11111111-2222-4333-8444-555555555555', true],
    ['POST', '/api/admin/lawn-assessment/reset-baseline/11111111-2222-4333-8444-555555555555', false],
    ['GET', '/api/admin/wiki', true],
    ['GET', '/api/admin/wiki/termite/baiting', true],
    ['POST', '/api/admin/wiki/update/termite/baiting', false],
    ['POST', '/api/admin/wiki/generate', false],
    ['GET', '/api/jobs/11111111-2222-4333-8444-555555555555/visual-moments', true],
    ['PATCH', '/api/visual-moments/11111111-2222-4333-8444-555555555555/visibility', false],
    ['GET', '/api/admin/feature-flags/all', false],
    ['POST', '/api/admin/feature-flags/toggle', false],
    ['GET', '/api/admin/notifications', true],
    ['GET', '/api/admin/notifications/unread-count', true],
    ['PUT', '/api/admin/notifications/read-all', true],
    ['PUT', '/api/admin/notifications/11111111-2222-4333-8444-555555555555/read', true],
    ['PUT', '/api/admin/notifications/11111111-2222-4333-8444-555555555555/done', false],
    ['PUT', '/api/admin/notifications/11111111-2222-4333-8444-555555555555/reopen', false],
    ['GET', '/api/admin/notifications/done', false],
  ])('%s %s → %s', (method, path, expected) => {
    expect(scope.technicianMayReach(method, path)).toBe(expected);
  });

  test('the shadow-log key is the matched route template: no record values, lowercase words included (codex #5568 r10)', () => {
    const at = (baseUrl, path) => ({ baseUrl, route: { path } });
    expect(scope.shadowRouteKey('DELETE', at('/api/admin/call-recordings', '/blocked/:phone'))).toBe('DELETE /api/admin/call-recordings/blocked/:phone');
    expect(scope.shadowRouteKey('POST', at('/api/admin/seo-diagnosis', '/tools/:tool'))).toBe('POST /api/admin/seo-diagnosis/tools/:tool');
    expect(scope.shadowRouteKey('GET', at('/api/admin/kb', '/stats'))).toBe('GET /api/admin/kb/stats');
    expect(scope.shadowRouteKey('GET', { baseUrl: '/api/admin/kb' })).toBe('GET (unmatched)');
  });

  test('a trailing slash does not widen or narrow the match', () => {
    const req = { baseUrl: '/api/admin/kb', path: '/' };
    expect(scope.normalizePath(req)).toBe('/api/admin/kb');
  });
});

describe('shadow log', () => {
  const EventEmitter = require('events');
  const finish = (req) => { const res = new EventEmitter(); scope.enforceTechnicianScope(req, res); return res; };

  test('varying a lowercase parameter on one route logs one line (codex #5568 r10)', () => {
    scope._shadowLoggedForTests.clear();
    const { info } = logger;
    info.mockClear();
    for (const tool of ['a', 'b', 'c', 'dd', 'eee']) {
      const req = { techRole: 'technician', method: 'POST', baseUrl: '/api/admin/seo-diagnosis', path: `/tools/${tool}` };
      const res = finish(req);
      req.route = { path: '/tools/:tool' };
      res.emit('finish');
    }
    const lines = info.mock.calls.filter(([m]) => m.includes('would-deny technician'));
    expect(lines).toHaveLength(1);
    expect(lines[0][0]).toContain('POST /api/admin/seo-diagnosis/tools/:tool');
    scope._shadowLoggedForTests.clear();
  });

  test('a request through two staff routers logs once', () => {
    scope._shadowLoggedForTests.clear();
    const { info } = logger;
    info.mockClear();
    const req = { techRole: 'technician', method: 'GET', baseUrl: '/api/admin/zz', path: '/x' };
    const res = new EventEmitter();
    scope.enforceTechnicianScope(req, res);
    scope.enforceTechnicianScope(req, res);
    req.route = { path: '/x' };
    res.emit('finish');
    expect(info.mock.calls.filter(([m]) => m.includes('would-deny technician'))).toHaveLength(1);
    scope._shadowLoggedForTests.clear();
  });

  test('the set stops growing at the cap and says so once', () => {
    scope._shadowLoggedForTests.clear();
    const { info, warn } = logger;
    info.mockClear();
    warn.mockClear();
    for (let i = 0; i < scope.SHADOW_LOG_CAP + 25; i += 1) {
      const req = { techRole: 'technician', method: 'GET', baseUrl: `/api/admin/zz-${i}`, path: '/' };
      const res = finish(req);
      req.route = { path: '/' };
      res.emit('finish');
    }
    expect(info.mock.calls.filter(([m]) => m.includes('would-deny technician')).length).toBe(scope.SHADOW_LOG_CAP);
    expect(warn.mock.calls.filter(([m]) => m.includes('reached')).length).toBe(1);
    scope._shadowLoggedForTests.clear();
  });
});

describe('gate ON', () => {
  beforeEach(() => { mockGateOn = true; });

  test('a technician is refused off-list routes before the handler, with the scope code', async () => {
    await withServer(async (base) => {
      const res = await call(base, tokenFor('tech-1'), 'POST', '/api/admin/kb/11111111-2222-4333-8444-555555555555/verify');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Admin access required', code: 'TECHNICIAN_SCOPE' });
      const rec = await call(base, tokenFor('tech-1'), 'GET', '/api/admin/call-recordings/recordings');
      expect(rec.status).toBe(403);
    });
    expect(logger.info).not.toHaveBeenCalled();
  });

  test('a technician still reaches listed routes, including router root paths', async () => {
    await withServer(async (base) => {
      expect(await (await call(base, tokenFor('tech-1'), 'GET', '/api/admin/kb')).json()).toEqual({ ok: 'listed' });
      expect(await (await call(base, tokenFor('tech-1'), 'GET', '/api/admin/schedule/week')).json()).toEqual({ ok: 'week' });
      expect(await (await call(base, tokenFor('tech-1'), 'GET', '/api/admin/call-recordings/commitments/open')).json()).toEqual({ ok: 'promises' });
    });
  });

  test('a non-admin role other than technician is also denied (default-deny, not keyed on one role)', async () => {
    const res = { status: jest.fn(function (c) { this.code = c; return this; }), json: jest.fn(function (b) { this.body = b; return this; }) };
    expect(scope.enforceTechnicianScope({ techRole: 'csr', method: 'GET', baseUrl: '/api/admin/kb', path: '/x/verify' }, res)).toBe(true);
    expect(res.code).toBe(403);
  });

  test('an admin is never affected', async () => {
    await withServer(async (base) => {
      expect(await (await call(base, tokenFor('admin-1'), 'POST', '/api/admin/kb/11111111-2222-4333-8444-555555555555/verify')).json()).toEqual({ ok: 'verified' });
      expect(await (await call(base, tokenFor('admin-1'), 'GET', '/api/admin/call-recordings/recordings')).json()).toEqual({ ok: 'recordings' });
    });
  });
});

describe('gate OFF (today)', () => {
  beforeEach(() => { mockGateOn = false; });

  test('nothing is denied; a would-deny line is logged once per route shape', async () => {
    await withServer(async (base) => {
      expect(await (await call(base, tokenFor('tech-1'), 'POST', '/api/admin/kb/11111111-2222-4333-8444-555555555555/verify')).json()).toEqual({ ok: 'verified' });
      expect(await (await call(base, tokenFor('tech-1'), 'POST', '/api/admin/kb/22222222-2222-4333-8444-555555555555/verify')).json()).toEqual({ ok: 'verified' });
      expect(await (await call(base, tokenFor('tech-1'), 'GET', '/api/admin/kb')).json()).toEqual({ ok: 'listed' });
    });
    const lines = logger.info.mock.calls.map(([m]) => m).filter((m) => m.includes('[staff-scope] would-deny'));
    expect(lines).toEqual([expect.stringContaining('POST /api/admin/kb/:id/verify')]);
    expect(lines[0]).not.toMatch(/1111|2222/);
  });
});
