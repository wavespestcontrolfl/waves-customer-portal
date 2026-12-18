'use strict';

/**
 * Deny-by-default route classification for customer portal contact sessions.
 *
 * Every customer-authenticated route mounted in server/index.js (authenticate /
 * authenticateAllowInactive) MUST appear in CONTACT_ROUTE_POLICY with one of:
 *   - 'view_only'   : reachable by both view-only and full-access contacts
 *   - 'full_access' : reachable only by full-access contacts (gated in PR 2)
 *   - 'holder_only' : primary account holder only (always 403 ACCOUNT_HOLDER_ONLY
 *                     for any contact session, even full-access)
 *
 * Anything absent from this table fails closed (denied). Enforced in CI by
 * server/tests/contact-route-classification.test.js so new portal routes never
 * open to contacts by accident.
 */

const CONTACT_ROUTE_TIERS = Object.freeze({
  VIEW_ONLY: 'view_only',
  FULL_ACCESS: 'full_access',
  HOLDER_ONLY: 'holder_only',
});

const { VIEW_ONLY, FULL_ACCESS, HOLDER_ONLY } = CONTACT_ROUTE_TIERS;

const r = (method, path, tier, reason) => Object.freeze({ method, path, tier, reason });

const CONTACT_ROUTE_POLICY = Object.freeze([
  // --- Auth & session ---
  r('GET', '/api/auth/me', VIEW_ONLY, 'Session identity payload'),
  r('GET', '/api/auth/properties', VIEW_ONLY, 'Properties this contact phone is listed on'),
  r('POST', '/api/auth/select-property', VIEW_ONLY, 'Switch between properties this contact is listed on'),
  r('PUT', '/api/auth/credit-preference', FULL_ACCESS, 'Billing credit auto-apply preference'),
  r('DELETE', '/api/auth/account', HOLDER_ONLY, 'Permanent account deletion is primary-holder-only'),

  // --- Primary holder profile ---
  r('PUT', '/api/customer/profile', HOLDER_ONLY, 'Primary holder phone/email/name stays holder-only'),
  r('POST', '/api/customer/profile/confirm-email', HOLDER_ONLY, 'Primary holder email confirmation stays holder-only'),

  // --- Schedule & visits ---
  r('GET', '/api/schedule', VIEW_ONLY, 'Upcoming schedule for this property'),
  r('GET', '/api/schedule/next', VIEW_ONLY, 'Next visit for this property'),
  r('POST', '/api/schedule/:id/confirm', FULL_ACCESS, 'Confirm upcoming appointment'),
  r('POST', '/api/schedule/:id/reschedule', FULL_ACCESS, 'Reschedule upcoming appointment'),
  r('POST', '/api/schedule/:id/prep-photos', FULL_ACCESS, 'Upload visit prep photos'),
  r('GET', '/api/schedule/account-next', HOLDER_ONLY, 'Account-wide multi-profile upcoming summary'),
  r('GET', '/api/schedule/properties-next', HOLDER_ONLY, 'Account-wide multi-property upcoming summary'),

  // --- Completed services & history ---
  r('GET', '/api/services', VIEW_ONLY, 'Service history for this property'),
  r('GET', '/api/services/stats/summary', VIEW_ONLY, 'Service summary stats for this property'),
  r('GET', '/api/services/:id', VIEW_ONLY, 'Single completed service detail'),

  // --- Documents & service reports ---
  r('GET', '/api/documents', VIEW_ONLY, 'Documents list (narrowed to reports for view-only)'),
  r('GET', '/api/documents/service-report/:serviceRecordId', VIEW_ONLY, 'Service report read'),
  r('GET', '/api/documents/:id/download', VIEW_ONLY, 'Document PDF download (narrowed for view-only)'),
  r('GET', '/api/documents/annual-plan/:id', FULL_ACCESS, 'Annual plan document'),
  r('GET', '/api/documents/contract/:id/download', FULL_ACCESS, 'Signed contract PDF read'),
  r('POST', '/api/documents/share/:id', FULL_ACCESS, 'Share document link'),

  // --- Live technician tracking ---
  r('GET', '/api/tracking/active', VIEW_ONLY, 'Active en-route technician tracker'),
  r('GET', '/api/tracking/today', VIEW_ONLY, 'Today service tracker'),
  r('GET', '/api/tracking/maps-key', VIEW_ONLY, 'Google Maps display key for tracker'),
  r('PUT', '/api/tracking/:id/step', HOLDER_ONLY, 'Legacy/internal tracking mutation'),
  r('POST', '/api/tracking/:id/note', HOLDER_ONLY, 'Legacy/internal tracking note'),
  r('PUT', '/api/tracking/:id/complete', HOLDER_ONLY, 'Legacy/internal tracking completion'),
  r('POST', '/api/tracking/demo/advance', HOLDER_ONLY, 'Demo tracking advancement'),

  // --- Push & own device registration ---
  r('GET', '/api/push/status', VIEW_ONLY, 'Contact own device push status'),
  r('POST', '/api/push/native-subscribe', VIEW_ONLY, 'Contact own device push subscription'),
  r('POST', '/api/push/native-unsubscribe', VIEW_ONLY, 'Contact own device push release'),
  r('POST', '/api/push/live-activity-token', HOLDER_ONLY, 'Live Activity token updates holder-only subscription row'),

  // --- Notifications & contacts ---
  r('GET', '/api/notifications/contact-preferences', VIEW_ONLY, 'Contact own notification choices'),
  r('PUT', '/api/notifications/contact-preferences', VIEW_ONLY, 'Contact own notification choices'),
  r('GET', '/api/notifications/preferences', HOLDER_ONLY, 'Primary holder notification settings'),
  r('PUT', '/api/notifications/preferences', HOLDER_ONLY, 'Primary holder notification settings'),
  r('POST', '/api/notifications/email-resubscribe', HOLDER_ONLY, 'Primary holder email resubscribe'),
  r('GET', '/api/notifications/property-preferences', HOLDER_ONLY, 'Account contact roster management'),
  r('PUT', '/api/notifications/property-preferences/:customerId', HOLDER_ONLY, 'Add/remove contacts and grant access'),
  r('GET', '/api/notifications/reminder-contacts/:customerId', HOLDER_ONLY, 'Call-named reminder contacts management'),
  r('POST', '/api/notifications/reminder-contacts/:customerId/:reminderId/stop', HOLDER_ONLY, 'Stop call-named reminder contact'),
  r('POST', '/api/notifications/reminder-contacts/:customerId/:reminderId/restart', HOLDER_ONLY, 'Restart call-named reminder contact'),
  r('GET', '/api/notification-prefs', HOLDER_ONLY, 'Legacy holder notification preferences'),
  r('PUT', '/api/notification-prefs', HOLDER_ONLY, 'Legacy holder notification preferences'),

  // --- Activity & app telemetry ---
  r('POST', '/api/customer/activity/page-view', VIEW_ONLY, 'Portal page-view beacon'),
  r('POST', '/api/customer/activity/push-open', VIEW_ONLY, 'Push open beacon'),
  r('POST', '/api/customer/activity/heartbeat', VIEW_ONLY, 'Session heartbeat beacon'),
  r('POST', '/api/customer/app-rating/claim', FULL_ACCESS, 'App Store review prompt claim'),

  // --- Billing, cards & Auto Pay (wallet locked when third-party payer in PR 2) ---
  r('GET', '/api/billing', FULL_ACCESS, 'Billing payments list'),
  r('GET', '/api/billing/balance', FULL_ACCESS, 'Current balance and open invoice links'),
  r('GET', '/api/billing/processor', FULL_ACCESS, 'Payment processor config'),
  r('GET', '/api/billing/cards', FULL_ACCESS, 'Saved payment methods'),
  r('GET', '/api/billing/cards/:id/bank-verification-link', FULL_ACCESS, 'ACH microdeposit verification link'),
  r('POST', '/api/billing/cards/setup-intent', FULL_ACCESS, 'Create card/bank setup intent'),
  r('POST', '/api/billing/cards', FULL_ACCESS, 'Save new payment method'),
  r('PUT', '/api/billing/cards/:id/default', FULL_ACCESS, 'Change default payment method'),
  r('DELETE', '/api/billing/cards/:id', FULL_ACCESS, 'Remove saved payment method'),
  r('GET', '/api/billing/autopay', FULL_ACCESS, 'Read Auto Pay status'),
  r('PUT', '/api/billing/autopay', FULL_ACCESS, 'Update Auto Pay enrollment (owner card yes)'),
  r('POST', '/api/billing/autopay/pause', FULL_ACCESS, 'Pause Auto Pay'),
  r('POST', '/api/billing/autopay/resume', FULL_ACCESS, 'Resume Auto Pay'),

  // --- One-tap add-ons & frequency changes (owner card yes) ---
  r('GET', '/api/one-tap/offers', FULL_ACCESS, 'Eligible add-on offers'),
  r('POST', '/api/one-tap/init', FULL_ACCESS, 'Start one-tap add-on checkout'),
  r('GET', '/api/one-tap/:purchaseId', FULL_ACCESS, 'Read one-tap purchase status'),
  r('GET', '/api/one-tap/:purchaseId/slots', FULL_ACCESS, 'Available slots for one-tap add-on'),
  r('POST', '/api/one-tap/:purchaseId/reserve', FULL_ACCESS, 'Reserve slot for one-tap add-on'),
  r('DELETE', '/api/one-tap/:purchaseId/reserve', FULL_ACCESS, 'Release one-tap slot reservation'),
  r('POST', '/api/one-tap/:purchaseId/confirm', FULL_ACCESS, 'Confirm one-tap add-on purchase'),
  r('GET', '/api/pest-frequency', FULL_ACCESS, 'Pest frequency options'),
  r('POST', '/api/pest-frequency/preview', FULL_ACCESS, 'Preview pest frequency change'),
  r('POST', '/api/pest-frequency/confirm', FULL_ACCESS, 'Confirm pest frequency change'),

  // --- Property, pets, gates, irrigation, service prefs ---
  r('GET', '/api/property/preferences', FULL_ACCESS, 'Read property access codes, pets, irrigation'),
  r('PUT', '/api/property/preferences', FULL_ACCESS, 'Edit property access codes, pets, irrigation'),
  r('GET', '/api/property/watering-plan', FULL_ACCESS, 'Read weekly watering plan'),
  r('GET', '/api/property/pet-name-ask', FULL_ACCESS, 'Home pet-name prompt'),
  r('GET', '/api/property/station-map', FULL_ACCESS, 'Termite/rodent station map'),
  r('GET', '/api/property/termite-bond', FULL_ACCESS, 'Read termite bond details'),
  r('GET', '/api/property/termite-annual-plan', FULL_ACCESS, 'Read termite annual renewal status'),
  r('GET', '/api/property/moving', FULL_ACCESS, 'Read moving feature availability'),
  r('POST', '/api/property/moving', HOLDER_ONLY, 'Initiating an account/service move stays holder-only'),
  r('POST', '/api/property/termite-annual-plan/decline', HOLDER_ONLY, 'Declining termite plan renewal stays holder-only (cancel holder only)'),
  r('GET', '/api/service-preferences', FULL_ACCESS, 'Read service preferences'),
  r('PUT', '/api/service-preferences', FULL_ACCESS, 'Update service preferences'),

  // --- Requests, cancellation & binding actions ---
  r('GET', '/api/requests', FULL_ACCESS, 'Read service requests'),
  r('POST', '/api/requests', FULL_ACCESS, 'Submit non-cancellation service request (cancellation category blocked per-handler in PR 2)'),
  r('POST', '/api/requests/cancel-resolution', HOLDER_ONLY, 'Plan cancellation stays holder-only'),
  r('POST', '/api/requests/cancel-resolution/accept', HOLDER_ONLY, 'Plan cancellation resolution stays holder-only'),
  r('POST', '/api/requests/restart-plan', HOLDER_ONLY, 'Restarting cancelled plan stays holder-only'),
  r('POST', '/api/requests/start-plan', HOLDER_ONLY, 'Starting new recurring plan agreement stays holder-only'),
  r('POST', '/api/reports/:reportToken/capa', HOLDER_ONLY, 'Commercial CAPA sign-off stays holder-only'),

  // --- Portal messages, in-app notifications, AI chat, photo ID ---
  r('GET', '/api/portal-messages', FULL_ACCESS, 'Read office messages thread'),
  r('GET', '/api/portal-messages/unread-count', FULL_ACCESS, 'Unread messages count'),
  r('POST', '/api/portal-messages', FULL_ACCESS, 'Send message to office (attributed to contact in PR 2)'),
  r('POST', '/api/portal-messages/read', FULL_ACCESS, 'Mark messages read'),
  r('GET', '/api/customer-notifications', FULL_ACCESS, 'In-app notification bell list'),
  r('GET', '/api/customer-notifications/unread-count', FULL_ACCESS, 'Unread bell count'),
  r('PUT', '/api/customer-notifications/read-all', FULL_ACCESS, 'Mark all in-app notifications read'),
  r('PUT', '/api/customer-notifications/:id/read', FULL_ACCESS, 'Mark one in-app notification read'),
  r('POST', '/api/ai/chat', FULL_ACCESS, 'Portal AI assistant chat'),
  r('POST', '/api/ai/chat/report', FULL_ACCESS, 'Portal report AI chat'),
  r('POST', '/api/customer-pricing/query', FULL_ACCESS, 'Portal pricing question lookup'),
  r('GET', '/api/photo-id', FULL_ACCESS, 'Pest/weed photo ID history'),
  r('POST', '/api/photo-id/:type', FULL_ACCESS, 'Submit pest/weed photo ID'),
  r('GET', '/api/photo-id/:type/:id', FULL_ACCESS, 'Read single photo ID result'),

  // --- Home cards, lawn health, feeds, guides, referrals, promotions ---
  r('GET', '/api/lawn-health/:customerId', FULL_ACCESS, 'Lawn health dashboard (enforces customerId === req.customerId)'),
  r('GET', '/api/lawn-health/:customerId/history', FULL_ACCESS, 'Lawn health history'),
  r('GET', '/api/lawn-health/:customerId/photos/:assessmentId', FULL_ACCESS, 'Lawn health assessment photos'),
  r('GET', '/api/property-score', FULL_ACCESS, 'Property score card'),
  r('GET', '/api/property-recommendations', FULL_ACCESS, 'Property recommendations'),
  r('POST', '/api/property-recommendations/request', FULL_ACCESS, 'Request a recommended service follow-up'),
  r('GET', '/api/property-alerts', FULL_ACCESS, 'Property alerts'),
  r('GET', '/api/misting-system', FULL_ACCESS, 'Misting system home card'),
  r('GET', '/api/yard-wrapped', FULL_ACCESS, 'Yard Wrapped home card'),
  r('GET', '/api/program-guides/:serviceLine', FULL_ACCESS, 'Program guide read'),
  r('GET', '/api/satisfaction/review-card', FULL_ACCESS, 'Review card prompt'),
  r('GET', '/api/promotions/relevant', FULL_ACCESS, 'Relevant customer promotions'),
  r('POST', '/api/promotions/:id/interest', FULL_ACCESS, 'Express interest in promotion'),
  r('POST', '/api/promotions/:id/dismiss', FULL_ACCESS, 'Dismiss promotion card'),
  r('GET', '/api/referrals', FULL_ACCESS, 'Referral program overview'),
  r('GET', '/api/referrals/stats', FULL_ACCESS, 'Referral stats'),
  r('POST', '/api/referrals', FULL_ACCESS, 'Submit referral'),
  r('POST', '/api/referrals/invite', FULL_ACCESS, 'Create referral invite'),
  r('POST', '/api/referrals/invite-email', FULL_ACCESS, 'Send referral invite email'),
  r('GET', '/api/feed/blog', FULL_ACCESS, 'Learn tab blog feed'),
  r('GET', '/api/feed/newsletter', FULL_ACCESS, 'Learn tab newsletter feed'),
  r('GET', '/api/feed/experts', FULL_ACCESS, 'Learn tab experts feed'),
  r('GET', '/api/feed/local', FULL_ACCESS, 'Learn tab local feed'),
  r('GET', '/api/feed/alerts', FULL_ACCESS, 'Learn tab alerts feed'),
  r('GET', '/api/feed/monthly-tip', FULL_ACCESS, 'Learn tab monthly tip'),
  r('GET', '/api/feed/faq', FULL_ACCESS, 'Learn tab FAQ feed'),
  r('GET', '/api/feed/weather', FULL_ACCESS, 'Home weather widget'),
  r('GET', '/api/feed/yard', FULL_ACCESS, 'Home yard feed'),
]);

function normalizeRoutePath(rawPath) {
  const withoutQuery = String(rawPath || '').split('?')[0];
  return withoutQuery.replace(/\/+$/, '') || '/';
}

function compileRouteMatcher(routePath) {
  if (!routePath.includes(':')) return routePath;
  const escaped = routePath
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${escaped}$`);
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

// Pre-split exact vs parameterized entries so exact static paths always win
// before a parameterized sibling (e.g. /api/services/stats/summary vs /api/services/:id).
const EXACT_POLICY = new Map();
const PARAM_POLICY = [];
for (const entry of CONTACT_ROUTE_POLICY) {
  if (entry.path.includes(':')) {
    PARAM_POLICY.push({ ...entry, matcher: compileRouteMatcher(entry.path) });
  } else {
    EXACT_POLICY.set(`${entry.method} ${normalizeRoutePath(entry.path)}`, entry.tier);
  }
}

function classifyContactRoute(method, pathname) {
  const upper = String(method || '').toUpperCase();
  const normalized = normalizeRoutePath(pathname);
  const exact = EXACT_POLICY.get(`${upper} ${normalized}`);
  if (exact) return exact;
  for (const entry of PARAM_POLICY) {
    if (entry.method === upper && entry.matcher.test(normalized)) return entry.tier;
  }
  return null;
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
