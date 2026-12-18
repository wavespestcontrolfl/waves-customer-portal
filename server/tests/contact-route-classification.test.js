'use strict';

/**
 * CI route-classification guard for customer portal contact sessions.
 *
 * Parses server/index.js and every mounted customer-authenticated route file
 * with Acorn AST to guarantee that:
 *   1. Every customer-authenticated route (router-wide, path-scoped router.use,
 *      or per-route authenticate/authenticateAllowInactive) is explicitly
 *      classified in server/config/contact-route-policy.js.
 *   2. Non-literal/unresolved authenticated route paths fail CI instead of
 *      silently slipping through.
 *   3. Zero stale or duplicate entries exist, static routes override
 *      parameterized siblings deterministically, and unlisted routes fail closed.
 */

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const walk = require('acorn-walk');

const {
  CONTACT_ROUTE_TIERS,
  CONTACT_ROUTE_POLICY,
  VIEW_ONLY_CONTACT_ROUTES,
  FULL_ACCESS_CONTACT_ROUTES,
  normalizeRoutePath,
  classifyContactRoute,
  routeMatchesContactTier,
} = require('../config/contact-route-policy');

const ROOT = path.resolve(__dirname, '..', '..');
const INDEX_PATH = path.join(ROOT, 'server', 'index.js');
const ROUTES_DIR = path.join(ROOT, 'server', 'routes');
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

function hasIdent(node, names) {
  let found = false;
  walk.simple(node, {
    Identifier(n) {
      if (names.has(n.name)) found = true;
    },
  });
  return found;
}

function extractPaths(node) {
  if (!node) return { paths: [], unresolved: true };
  if (node.type === 'Literal' && typeof node.value === 'string') return { paths: [node.value], unresolved: false };
  if (node.type === 'ArrayExpression') {
    const paths = [];
    for (const el of node.elements) {
      const sub = extractPaths(el);
      if (sub.unresolved) return { paths: [], unresolved: true };
      paths.push(...sub.paths);
    }
    return { paths, unresolved: paths.length === 0 };
  }
  return { paths: [], unresolved: true };
}

function pathMatchesPrefix(routePath, prefix) {
  const normRoute = normalizeRoutePath(routePath);
  const normPrefix = normalizeRoutePath(prefix);
  return normPrefix === '/' || normRoute === normPrefix || normRoute.startsWith(`${normPrefix}/`);
}

function extractMountedCustomerRoutes() {
  const idxSrc = fs.readFileSync(INDEX_PATH, 'utf8');
  const vars = new Map();
  for (const m of idxSrc.matchAll(/const\s+(\w+)\s*=\s*require\('\.\/routes\/([\w-]+)'\)/g)) {
    vars.set(m[1], m[2]);
  }
  const mountMap = new Map();
  for (const m of idxSrc.matchAll(/app\.use\(\s*'([^']+)'\s*,([^;]*?)\);/gs)) {
    const mount = m[1];
    const expr = m[2];
    const files = new Set();
    for (const r of expr.matchAll(/require\('\.\/routes\/([\w-]+)'\)(?!\.\w+)/g)) files.add(r[1]);
    for (const v of expr.matchAll(/\b(\w+)\b/g)) if (vars.has(v[1])) files.add(vars.get(v[1]));
    for (const f of files) {
      if (!mountMap.has(f)) mountMap.set(f, mount);
    }
  }

  const customerAuthNames = new Set(['authenticate', 'authenticateAllowInactive']);
  const adminAuthNames = new Set(['adminAuthenticate', 'requireAdmin', 'requireTechOrAdmin']);
  const discovered = [];
  const unresolved = [];

  for (const filename of fs.readdirSync(ROUTES_DIR).filter((x) => x.endsWith('.js')).sort()) {
    const src = fs.readFileSync(path.join(ROUTES_DIR, filename), 'utf8');
    if (!/middleware\/auth/.test(src) || !/\bauthenticate(AllowInactive)?\b/.test(src)) continue;
    const base = filename.replace(/\.js$/, '');
    const mount = mountMap.get(base);
    if (!mount) continue;

    const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script' });
    let wideAuthFrom = Infinity;
    const scopedAuthPrefixes = [];

    walk.simple(ast, {
      CallExpression(node) {
        if (
          node.callee.type === 'MemberExpression'
          && node.callee.object.name === 'router'
          && node.callee.property.name === 'use'
        ) {
          const first = node.arguments[0];
          const isPath = first && (first.type === 'Literal' || first.type === 'ArrayExpression');
          if (!isPath && node.arguments.some((arg) => hasIdent(arg, customerAuthNames))) {
            wideAuthFrom = Math.min(wideAuthFrom, node.start);
          } else if (isPath && node.arguments.slice(1).some((arg) => hasIdent(arg, customerAuthNames))) {
            const parsed = extractPaths(first);
            if (parsed.unresolved) {
              unresolved.push(`router.use(<non-literal>, authenticate) in ${base}.js`);
            } else {
              for (const p of parsed.paths) scopedAuthPrefixes.push({ prefix: p, from: node.start });
            }
          }
        }
      },
    });

    walk.simple(ast, {
      CallExpression(node) {
        if (node.callee.type !== 'MemberExpression' || node.callee.object.name !== 'router') return;
        const method = node.callee.property.name;
        if (!HTTP_METHODS.has(method)) return;
        const mwArgs = node.arguments.slice(1, -1);
        if (mwArgs.some((arg) => hasIdent(arg, adminAuthNames))) return;
        const perRouteCustomerAuth = mwArgs.some((arg) => hasIdent(arg, customerAuthNames));
        const parsed = extractPaths(node.arguments[0]);
        if (parsed.unresolved) {
          if (node.start >= wideAuthFrom || perRouteCustomerAuth || scopedAuthPrefixes.some((s) => node.start >= s.from)) {
            unresolved.push(`${method.toUpperCase()} <non-literal> (${base}.js)`);
          }
          return;
        }
        for (const p of parsed.paths) {
          const coveredByScopedUse = scopedAuthPrefixes.some((s) => node.start >= s.from && pathMatchesPrefix(p, s.prefix));
          if (node.start < wideAuthFrom && !perRouteCustomerAuth && !coveredByScopedUse) continue;
          const full = normalizeRoutePath(`${mount}${p === '/' ? '' : p}`);
          discovered.push({ file: base, method: method.toUpperCase(), path: full });
        }
      },
    });
  }

  return { discovered, unresolved };
}

describe('contact-route-policy — exhaustive deny-by-default portal route classification', () => {
  const { discovered: mountedRoutes, unresolved } = extractMountedCustomerRoutes();

  it('rejects any unresolved non-literal customer-authenticated route declaration', () => {
    expect(unresolved).toEqual([]);
  });

  it('classifies every mounted customer-authenticated route (zero unclassified routes)', () => {
    const policyKeys = new Set(CONTACT_ROUTE_POLICY.map((e) => `${e.method} ${normalizeRoutePath(e.path)}`));
    const unclassified = mountedRoutes
      .filter((route) => !policyKeys.has(`${route.method} ${route.path}`))
      .map((route) => `${route.method} ${route.path} (${route.file}.js)`);
    expect(unclassified).toEqual([]);
  });

  it('has no stale or duplicate entries in CONTACT_ROUTE_POLICY', () => {
    const mountedKeys = new Set(mountedRoutes.map((r) => `${r.method} ${r.path}`));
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

  it('fails closed on any unknown route and resolves overlapping static vs parameterized routes deterministically', () => {
    expect(classifyContactRoute('POST', '/api/future/unclassified-endpoint')).toBeNull();
    expect(routeMatchesContactTier({ method: 'POST', baseUrl: '/api/future', path: '/unclassified-endpoint' }, CONTACT_ROUTE_TIERS.VIEW_ONLY)).toBe(false);
    expect(routeMatchesContactTier({ method: 'POST', baseUrl: '/api/future', path: '/unclassified-endpoint' }, CONTACT_ROUTE_TIERS.FULL_ACCESS)).toBe(false);
    // Static siblings over parameterized siblings:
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
