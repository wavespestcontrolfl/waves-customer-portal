'use strict';

/**
 * Deny-by-default route classification for customer portal contact sessions.
 *
 * Every customer-authenticated route mounted in server/index.js (authenticate /
 * authenticateAllowInactive) MUST appear in CONTACT_ROUTE_POLICY with one of:
 *   - 'view_only'   : reachable by both view-only and full-access contacts
 *   - 'full_access' : reachable only by full-access contacts (each route moves
 *                     here ONLY in the PR that adds its property-scope, payer,
 *                     and handler-level guards — zero routes pre-opened in PR 1)
 *   - 'holder_only' : primary account holder only (always 403 ACCOUNT_HOLDER_ONLY)
 *
 * Unlisted routes fail closed (denied). Enforced in CI by
 * server/tests/contact-route-classification.test.js.
 */

const CONTACT_ROUTE_TIERS = Object.freeze({
  VIEW_ONLY: 'view_only',
  FULL_ACCESS: 'full_access',
  HOLDER_ONLY: 'holder_only',
});

const { VIEW_ONLY, FULL_ACCESS, HOLDER_ONLY } = CONTACT_ROUTE_TIERS;

const tierEntries = (tier, routes) => routes.map(([method, path]) => Object.freeze({ method, path, tier }));

const CONTACT_ROUTE_POLICY = Object.freeze([
  ...tierEntries(VIEW_ONLY, [
    ['GET', '/api/auth/me'],
    ['GET', '/api/auth/properties'],
    ['POST', '/api/auth/select-property'],
    ['GET', '/api/schedule'],
    ['GET', '/api/schedule/next'],
    ['GET', '/api/services'],
    ['GET', '/api/services/stats/summary'],
    ['GET', '/api/services/:id'],
    ['GET', '/api/documents'],
    ['GET', '/api/documents/service-report/:serviceRecordId'],
    ['GET', '/api/documents/:id/download'],
    ['GET', '/api/tracking/active'],
    ['GET', '/api/tracking/today'],
    ['GET', '/api/tracking/maps-key'],
    ['GET', '/api/push/status'],
    ['POST', '/api/push/native-subscribe'],
    ['POST', '/api/push/native-unsubscribe'],
    ['GET', '/api/notifications/contact-preferences'],
    ['PUT', '/api/notifications/contact-preferences'],
    ['POST', '/api/customer/activity/page-view'],
    ['POST', '/api/customer/activity/push-open'],
    ['POST', '/api/customer/activity/heartbeat'],
  ]),
  ...tierEntries(FULL_ACCESS, [
    // Populated only in PR 2 alongside per-handler property-scope, payer, and cancel guards.
  ]),
  ...tierEntries(HOLDER_ONLY, [
    ['PUT', '/api/auth/credit-preference'],
    ['DELETE', '/api/auth/account'],
    ['PUT', '/api/customer/profile'],
    ['POST', '/api/customer/profile/confirm-email'],
    ['POST', '/api/schedule/:id/confirm'],
    ['POST', '/api/schedule/:id/reschedule'],
    ['POST', '/api/schedule/:id/prep-photos'],
    ['GET', '/api/schedule/account-next'],
    ['GET', '/api/schedule/properties-next'],
    ['GET', '/api/documents/annual-plan/:id'],
    ['GET', '/api/documents/contract/:id/download'],
    ['POST', '/api/documents/share/:id'],
    ['PUT', '/api/tracking/:id/step'],
    ['POST', '/api/tracking/:id/note'],
    ['PUT', '/api/tracking/:id/complete'],
    ['POST', '/api/tracking/demo/advance'],
    ['POST', '/api/push/live-activity-token'],
    ['GET', '/api/notifications/preferences'],
    ['PUT', '/api/notifications/preferences'],
    ['POST', '/api/notifications/email-resubscribe'],
    ['GET', '/api/notifications/property-preferences'],
    ['PUT', '/api/notifications/property-preferences/:customerId'],
    ['GET', '/api/notifications/reminder-contacts/:customerId'],
    ['POST', '/api/notifications/reminder-contacts/:customerId/:reminderId/stop'],
    ['POST', '/api/notifications/reminder-contacts/:customerId/:reminderId/restart'],
    ['GET', '/api/notification-prefs'],
    ['PUT', '/api/notification-prefs'],
    ['POST', '/api/customer/app-rating/claim'],
    ['GET', '/api/billing'],
    ['GET', '/api/billing/balance'],
    ['GET', '/api/billing/processor'],
    ['GET', '/api/billing/cards'],
    ['GET', '/api/billing/cards/:id/bank-verification-link'],
    ['POST', '/api/billing/cards/setup-intent'],
    ['POST', '/api/billing/cards'],
    ['PUT', '/api/billing/cards/:id/default'],
    ['DELETE', '/api/billing/cards/:id'],
    ['GET', '/api/billing/autopay'],
    ['PUT', '/api/billing/autopay'],
    ['POST', '/api/billing/autopay/pause'],
    ['POST', '/api/billing/autopay/resume'],
    ['GET', '/api/one-tap/offers'],
    ['POST', '/api/one-tap/init'],
    ['GET', '/api/one-tap/:purchaseId'],
    ['GET', '/api/one-tap/:purchaseId/slots'],
    ['POST', '/api/one-tap/:purchaseId/reserve'],
    ['DELETE', '/api/one-tap/:purchaseId/reserve'],
    ['POST', '/api/one-tap/:purchaseId/confirm'],
    ['GET', '/api/pest-frequency'],
    ['POST', '/api/pest-frequency/preview'],
    ['POST', '/api/pest-frequency/confirm'],
    ['GET', '/api/property/preferences'],
    ['PUT', '/api/property/preferences'],
    ['GET', '/api/property/watering-plan'],
    ['GET', '/api/property/pet-name-ask'],
    ['GET', '/api/property/station-map'],
    ['GET', '/api/property/termite-bond'],
    ['GET', '/api/property/termite-annual-plan'],
    ['GET', '/api/property/moving'],
    ['POST', '/api/property/moving'],
    ['POST', '/api/property/termite-annual-plan/decline'],
    ['GET', '/api/service-preferences'],
    ['PUT', '/api/service-preferences'],
    ['GET', '/api/requests'],
    ['POST', '/api/requests'],
    ['POST', '/api/requests/cancel-resolution'],
    ['POST', '/api/requests/cancel-resolution/accept'],
    ['POST', '/api/requests/restart-plan'],
    ['POST', '/api/requests/start-plan'],
    ['POST', '/api/reports/:reportToken/capa'],
    ['GET', '/api/portal-messages'],
    ['GET', '/api/portal-messages/unread-count'],
    ['POST', '/api/portal-messages'],
    ['POST', '/api/portal-messages/read'],
    ['GET', '/api/customer-notifications'],
    ['GET', '/api/customer-notifications/unread-count'],
    ['PUT', '/api/customer-notifications/read-all'],
    ['PUT', '/api/customer-notifications/:id/read'],
    ['POST', '/api/ai/chat'],
    ['POST', '/api/ai/chat/report'],
    ['POST', '/api/customer-pricing/query'],
    ['GET', '/api/photo-id'],
    ['POST', '/api/photo-id/:type'],
    ['GET', '/api/photo-id/:type/:id'],
    ['GET', '/api/lawn-health/:customerId'],
    ['GET', '/api/lawn-health/:customerId/history'],
    ['GET', '/api/lawn-health/:customerId/photos/:assessmentId'],
    ['GET', '/api/property-score'],
    ['GET', '/api/property-recommendations'],
    ['POST', '/api/property-recommendations/request'],
    ['GET', '/api/property-alerts'],
    ['GET', '/api/misting-system'],
    ['GET', '/api/yard-wrapped'],
    ['GET', '/api/program-guides/:serviceLine'],
    ['GET', '/api/satisfaction/review-card'],
    ['GET', '/api/promotions/relevant'],
    ['POST', '/api/promotions/:id/interest'],
    ['POST', '/api/promotions/:id/dismiss'],
    ['GET', '/api/referrals'],
    ['GET', '/api/referrals/stats'],
    ['POST', '/api/referrals'],
    ['POST', '/api/referrals/invite'],
    ['POST', '/api/referrals/invite-email'],
    ['GET', '/api/feed/blog'],
    ['GET', '/api/feed/newsletter'],
    ['GET', '/api/feed/experts'],
    ['GET', '/api/feed/local'],
    ['GET', '/api/feed/alerts'],
    ['GET', '/api/feed/monthly-tip'],
    ['GET', '/api/feed/faq'],
    ['GET', '/api/feed/weather'],
    ['GET', '/api/feed/yard'],
  ]),
]);

function normalizeRoutePath(rawPath) {
  const withoutQuery = String(rawPath || '').split('?')[0];
  return withoutQuery.replace(/\/+$/, '').toLowerCase() || '/';
}

function compileRouteMatcher(routePath) {
  const normalized = normalizeRoutePath(routePath);
  if (!normalized.includes(':')) return normalized;
  const escaped = normalized
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${escaped}$`, 'i');
}

function toRouteTuples(entries) {
  return Object.freeze(entries.map((entry) => Object.freeze([entry.method, compileRouteMatcher(entry.path)])));
}

const VIEW_ONLY_CONTACT_ROUTES = toRouteTuples(
  CONTACT_ROUTE_POLICY.filter((entry) => entry.tier === VIEW_ONLY),
);

const FULL_ACCESS_CONTACT_ROUTES = toRouteTuples(
  CONTACT_ROUTE_POLICY.filter((entry) => entry.tier === VIEW_ONLY || entry.tier === FULL_ACCESS),
);

const EXACT_POLICY = new Map();
const PARAM_POLICY = [];
for (const entry of CONTACT_ROUTE_POLICY) {
  if (entry.path.includes(':')) {
    PARAM_POLICY.push({ ...entry, matcher: compileRouteMatcher(entry.path) });
  } else {
    EXACT_POLICY.set(`${entry.method} ${normalizeRoutePath(entry.path)}`, entry.tier);
  }
}

const TIER_RESTRICTIVENESS = Object.freeze({
  [VIEW_ONLY]: 1,
  [FULL_ACCESS]: 2,
  [HOLDER_ONLY]: 3,
});

function classifyContactRoute(method, pathname) {
  const upper = String(method || '').toUpperCase();
  const normalized = normalizeRoutePath(pathname);
  const exact = EXACT_POLICY.get(`${upper} ${normalized}`);
  if (exact) return exact;
  // When multiple parameterized routes match the same path (e.g.
  // GET /api/documents/annual-plan/download matches both /:id/download and
  // /annual-plan/:id), always select the most restrictive tier (fail closed).
  let matchedTier = null;
  for (const entry of PARAM_POLICY) {
    if (entry.method !== upper || !entry.matcher.test(normalized)) continue;
    if (!matchedTier || TIER_RESTRICTIVENESS[entry.tier] > TIER_RESTRICTIVENESS[matchedTier]) {
      matchedTier = entry.tier;
    }
  }
  return matchedTier;
}

function routeMatchesContactTier(req, maxTier) {
  const full = normalizeRoutePath(`${req.baseUrl || ''}${req.path || ''}`);
  const tier = classifyContactRoute(req.method, full);
  if (!tier) return false;
  if (maxTier === VIEW_ONLY) return tier === VIEW_ONLY;
  if (maxTier === FULL_ACCESS) return tier === VIEW_ONLY || tier === FULL_ACCESS;
  return false;
}

module.exports = {
  CONTACT_ROUTE_TIERS,
  CONTACT_ROUTE_POLICY,
  VIEW_ONLY_CONTACT_ROUTES,
  FULL_ACCESS_CONTACT_ROUTES,
  normalizeRoutePath,
  compileRouteMatcher,
  classifyContactRoute,
  routeMatchesContactTier,
};
