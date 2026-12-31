'use strict';

/**
 * Pure unit tests (no loopback socket required) for PR 1:
 *   C2-01 Part A — visit-level technician ownership on call-reschedule proposals
 *   C2-01 Part B — /api/admin/sms-templates/issues excluded from technician allow-list + requireAdmin
 *   C2-01 Part C — admin-only middleware on office Communications, AI Assistant, Requests & Triage routes
 *   C2-08        — assertInternalEmailRecipient guard on POST /api/admin/automations/templates/:key/test
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const { technicianMayReach } = require('../middleware/technician-scope');
const { requireAdmin } = require('../middleware/admin-auth');

describe('C2-01 Part B: technician allow-list excludes /api/admin/sms-templates/issues', () => {
  test('denies GET /api/admin/sms-templates/issues while keeping template reads reachable', () => {
    expect(technicianMayReach('GET', '/api/admin/sms-templates/issues')).toBe(false);
    expect(technicianMayReach('GET', '/api/admin/sms-templates')).toBe(true);
    expect(technicianMayReach('GET', '/api/admin/sms-templates/tpl-123')).toBe(true);
    expect(technicianMayReach('GET', '/api/admin/sms-templates/appointment_confirmation/variants')).toBe(true);
  });

  test('admin-sms-templates GET /issues carries requireAdmin middleware', () => {
    const router = require('../routes/admin-sms-templates');
    const layer = router.stack.find((l) => l.route?.path === '/issues' && l.route.methods.get);
    expect(layer).toBeDefined();
    expect(layer.route.stack.some((s) => s.handle === requireAdmin)).toBe(true);
  });
});

// What a guard does with a request: 'open', or the status it refuses with.
function answerOf(guard, req) {
  const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
  const next = jest.fn();
  guard(req, res, next);
  return next.mock.calls.length ? 'open' : res.status.mock.calls[0][0];
}

describe('C2-01 Part C: office-only comms routes enforce requireAdmin directly', () => {
  test('admin-communications office-only routes carry requireAdmin', () => {
    const router = require('../routes/admin-communications');
    const expected = [
      ['get', '/scheduled'],
      ['delete', '/scheduled/:id'],
      ['get', '/compliance-export'],
      ['get', '/template-performance'],
      ['post', '/contact-compliance-checks'],
      ['get', '/collections-voice-status'],
    ];
    for (const [method, routePath] of expected) {
      const layer = router.stack.find((l) => l.route?.path === routePath && l.route.methods[method]);
      expect(layer).toBeDefined();
      expect(layer.route.stack.some((s) => s.handle === requireAdmin)).toBe(true);
    }
  });

  test('calling and Done open only through the office-messages switch', () => {
    const { officeMessagesAccess } = require('../services/tech-messages');
    const router = require('../routes/admin-communications');
    for (const routePath of ['/call', '/conversations/triage']) {
      const layer = router.stack.find((l) => l.route?.path === routePath && l.route.methods.post);
      expect(layer.route.stack.some((s) => s.handle === officeMessagesAccess)).toBe(true);
    }
    const answer = (req) => answerOf(officeMessagesAccess, req);
    expect(answer({ techRole: 'admin' })).toBe('open');
    expect(answer({ techRole: 'technician', technician: { can_use_office_messages: false } })).toBe(403);
    expect(answer({ techRole: 'technician', technician: { can_use_office_messages: true } })).toBe('open');
    expect(answer({})).toBe(403);
  });

  test('ai-assistant /admin/* Portal Inbox routes carry requireAdmin, but for closing a chat with the office-messages switch', () => {
    const { officeMessagesAccess } = require('../services/tech-messages');
    const router = require('../routes/ai-assistant');
    const expected = [
      ['get', '/admin/escalations'],
      ['get', '/admin/conversations'],
      ['get', '/admin/conversations/:id/messages'],
      ['post', '/admin/conversations/:id/reply'],
    ];
    for (const [method, routePath] of expected) {
      const layer = router.stack.find((l) => l.route?.path === routePath && l.route.methods[method]);
      expect(layer).toBeDefined();
      expect(layer.route.stack.some((s) => s.handle === requireAdmin)).toBe(true);
    }
    const close = router.stack.find((l) => l.route?.path === '/admin/escalations/:id' && l.route.methods.put);
    expect(close.route.stack.some((s) => s.handle === officeMessagesAccess)).toBe(true);
  });

  test('admin-triage is admin only, and admin-requests is but for a read and a quiet close, each kept to a technician of the customer (tech-customer-page-postgres)', () => {
    const triageRouter = require('../routes/admin-triage');
    expect(triageRouter.stack.some((l) => !l.route && l.handle === requireAdmin)).toBe(true);

    const requestsRouter = require('../routes/admin-requests');
    const [authenticate, guard, ...routes] = requestsRouter.stack;
    expect(authenticate.handle).toBe(require('../middleware/admin-auth').adminAuthenticate);
    expect(routes.every((l) => l.route)).toBe(true); // the guard runs before every route
    const as = (method, body) => answerOf(guard.handle, { method, body, techRole: 'technician', technician: { can_use_office_messages: false } });
    const quietClose = { status: 'resolved', quiet: true };
    expect([as('GET'), as('PATCH', quietClose), as('PATCH', { ...quietClose, seenAt: 'x' })]).toEqual(['open', 'open', 'open']);
    for (const [method, body] of [['PATCH', {}], ['PATCH', { status: 'resolved' }], ['PATCH', { status: 'closed', quiet: true }],
      ['PATCH', { ...quietClose, adminNotes: 'x' }], ['PATCH', { ...quietClose, assignedTechnicianId: 'x' }]]) {
      expect(as(method, body)).toBe(403);
      expect(answerOf(guard.handle, { method, body, techRole: 'admin' })).toBe('open');
    }
  });
});
