'use strict';

/**
 * CI route-classification guard for customer portal contact sessions.
 *
 * Reuses the repository's canonical static Express route scanner
 * (server/tests/route-surface/scan.js) to guarantee that:
 *   1. Every mounted customer-authenticated route (authenticate /
 *      authenticateAllowInactive, across every router mount and nested router)
 *      is explicitly classified in server/config/contact-route-policy.js.
 *   2. Zero scanner problems or unresolved route declarations slip through.
 *   3. Zero stale or duplicate entries exist, overlapping parameterized routes
 *      resolve conservatively to the most restrictive tier, and unknown routes
 *      fail closed.
 */

const { Scanner, routeKey } = require('./route-surface/scan');
const {
  CONTACT_ROUTE_TIERS,
  CONTACT_ROUTE_POLICY,
  VIEW_ONLY_CONTACT_ROUTES,
  FULL_ACCESS_CONTACT_ROUTES,
  normalizeRoutePath,
  classifyContactRoute,
  routeMatchesContactTier,
} = require('../config/contact-route-policy');

const CUSTOMER_AUTH_GUARDS = new Set(['authenticate', 'authenticateAllowInactive']);
// Post-authenticate router.use(...) gate/passthrough middlewares flagged as
// USE entries by route-surface/scan.js, pinned with their responder digest via
// routeKey() so replacing a middleware or adding a duplicate fails CI.
const REVIEWED_CUSTOMER_AUTH_USE_MIDDLEWARE = [
  'server/routes/customer-activity.js @ /api/customer/activity :: USE /api/customer/activity (inline function#5e453660)',
  'server/routes/photo-id.js @ /api/photo-id :: USE /api/photo-id (inline function#183db379)',
  'server/routes/portal-messages.js @ /api/portal-messages :: USE /api/portal-messages (inline function#231a71b3)',
];

describe('contact-route-policy — exhaustive deny-by-default portal route classification', () => {
  const scanResult = new Scanner().scan();
  const allCustomerAuthEntries = scanResult.routes.filter(
    (route) => Array.isArray(route.guards)
      && route.guards.some((guard) => CUSTOMER_AUTH_GUARDS.has(guard)),
  );
  const customerUseEntries = allCustomerAuthEntries.filter((route) => route.method === 'USE');
  const customerRoutes = allCustomerAuthEntries.filter((route) => route.method !== 'USE');

  it('has zero scanner problems, zero unresolved routes, and no unreviewed USE responders', () => {
    expect(scanResult.problems).toEqual([]);
    const unresolved = allCustomerAuthEntries
      .filter((route) => !route.resolved)
      .map((route) => `${route.method} ${route.path} (${route.router})`);
    expect(unresolved).toEqual([]);
    const actualUseKeys = customerUseEntries.map(routeKey).sort();
    expect(actualUseKeys).toEqual(REVIEWED_CUSTOMER_AUTH_USE_MIDDLEWARE);
    expect(customerRoutes.length).toBeGreaterThan(100);
  });

  it('classifies every mounted customer-authenticated route across all mounts (zero unclassified routes)', () => {
    const policyKeys = new Set(CONTACT_ROUTE_POLICY.map((e) => `${e.method} ${normalizeRoutePath(e.path)}`));
    const unclassified = customerRoutes
      .filter((route) => !policyKeys.has(`${route.method} ${normalizeRoutePath(route.path)}`))
      .map((route) => `${route.method} ${route.path} (${route.router} @ ${route.mount})`);
    expect(unclassified).toEqual([]);
  });

  it('has no stale or duplicate entries in CONTACT_ROUTE_POLICY', () => {
    const mountedKeys = new Set(customerRoutes.map((r) => `${r.method} ${normalizeRoutePath(r.path)}`));
    const seen = new Set();
    const duplicates = [];
    const stale = [];
    for (const entry of CONTACT_ROUTE_POLICY) {
      const key = `${entry.method} ${normalizeRoutePath(entry.path)}`;
      if (seen.has(key)) duplicates.push(key);
      seen.add(key);
      if (!mountedKeys.has(key)) stale.push(key);
    }
    expect(duplicates).toEqual([]);
    expect(stale).toEqual([]);
  });

  it('locks critical holder-only routes out of both view_only and full_access tiers', () => {
    const mustStayHolderOnly = [
      ['DELETE', '/api/auth/account'],
      ['PUT', '/api/customer/profile'],
      ['POST', '/api/customer/profile/confirm-email'],
      ['GET', '/api/notifications/preferences'],
      ['PUT', '/api/notifications/preferences'],
      ['POST', '/api/notifications/email-resubscribe'],
      ['GET', '/api/notifications/property-preferences'],
      ['PUT', '/api/notifications/property-preferences/cust-123'],
      ['GET', '/api/notifications/reminder-contacts/cust-123'],
      ['POST', '/api/notifications/reminder-contacts/cust-123/rem-1/stop'],
      ['POST', '/api/notifications/reminder-contacts/cust-123/rem-1/restart'],
      ['GET', '/api/notification-prefs'],
      ['PUT', '/api/notification-prefs'],
      ['POST', '/api/push/live-activity-token'],
      ['GET', '/api/schedule/account-next'],
      ['GET', '/api/schedule/properties-next'],
      ['POST', '/api/requests/cancel-resolution'],
      ['POST', '/api/requests/cancel-resolution/accept'],
      ['POST', '/api/requests/restart-plan'],
      ['POST', '/api/requests/start-plan'],
      ['POST', '/api/property/termite-annual-plan/decline'],
      ['POST', '/api/property/moving'],
      ['POST', '/api/reports/tok-abc/capa'],
    ];

    for (const [method, pathname] of mustStayHolderOnly) {
      expect(classifyContactRoute(method, pathname)).toBe(CONTACT_ROUTE_TIERS.HOLDER_ONLY);
      expect(routeMatchesContactTier({ method, baseUrl: '', path: pathname }, CONTACT_ROUTE_TIERS.VIEW_ONLY)).toBe(false);
      expect(routeMatchesContactTier({ method, baseUrl: '', path: pathname }, CONTACT_ROUTE_TIERS.FULL_ACCESS)).toBe(false);
    }
  });

  it('resolves overlapping parameterized routes conservatively regardless of path casing', () => {
    // Matches both GET /api/documents/:id/download (view_only) and
    // GET /api/documents/annual-plan/:id (holder_only) — holder_only must win,
    // including under mixed-case paths that Express routes case-insensitively.
    expect(classifyContactRoute('GET', '/api/documents/annual-plan/download')).toBe(CONTACT_ROUTE_TIERS.HOLDER_ONLY);
    expect(classifyContactRoute('GET', '/api/documents/Annual-Plan/download')).toBe(CONTACT_ROUTE_TIERS.HOLDER_ONLY);
    expect(routeMatchesContactTier({ method: 'GET', baseUrl: '/api/documents', path: '/Annual-Plan/download' }, CONTACT_ROUTE_TIERS.VIEW_ONLY)).toBe(false);
    expect(routeMatchesContactTier({ method: 'GET', baseUrl: '/api/documents', path: '/Annual-Plan/download' }, CONTACT_ROUTE_TIERS.FULL_ACCESS)).toBe(false);
    expect(classifyContactRoute('GET', '/api/Auth/Me')).toBe(CONTACT_ROUTE_TIERS.VIEW_ONLY);
  });

  it('fails closed on any unknown route and resolves static vs parameterized siblings deterministically', () => {
    expect(classifyContactRoute('POST', '/api/future/unclassified-endpoint')).toBeNull();
    expect(routeMatchesContactTier({ method: 'POST', baseUrl: '/api/future', path: '/unclassified-endpoint' }, CONTACT_ROUTE_TIERS.VIEW_ONLY)).toBe(false);
    expect(routeMatchesContactTier({ method: 'POST', baseUrl: '/api/future', path: '/unclassified-endpoint' }, CONTACT_ROUTE_TIERS.FULL_ACCESS)).toBe(false);
    expect(classifyContactRoute('GET', '/api/services/stats/summary')).toBe(CONTACT_ROUTE_TIERS.VIEW_ONLY);
    expect(classifyContactRoute('GET', '/api/services/svc-123')).toBe(CONTACT_ROUTE_TIERS.VIEW_ONLY);
    expect(classifyContactRoute('POST', '/api/billing/cards/setup-intent')).toBe(CONTACT_ROUTE_TIERS.HOLDER_ONLY);
    expect(classifyContactRoute('GET', '/api/documents/service-report/rec-1')).toBe(CONTACT_ROUTE_TIERS.VIEW_ONLY);
    expect(classifyContactRoute('GET', '/api/documents/contract/c-1/download')).toBe(CONTACT_ROUTE_TIERS.HOLDER_ONLY);
    expect(classifyContactRoute('POST', '/api/requests/cancel-resolution')).toBe(CONTACT_ROUTE_TIERS.HOLDER_ONLY);
    expect(VIEW_ONLY_CONTACT_ROUTES.length).toBeGreaterThan(10);
    // PR 1 foundation opens zero new routes to full_access ahead of PR 2 handler guards.
    expect(FULL_ACCESS_CONTACT_ROUTES).toEqual(VIEW_ONLY_CONTACT_ROUTES);
  });
});
