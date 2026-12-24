const express = require('express');
const rateLimit = require('express-rate-limit');
const Sentry = require('@sentry/node');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');

const router = express.Router();
const NATIVE_LINK_ERRORS = new Set([
  'plugin-error', 'listener-error', 'lookup-timeout', 'lookup-error',
  'storage-unavailable', 'navigation-failed',
]);

function isRoutineNativeReport(req) {
  return req.body?.context === 'native-links'
    && !NATIVE_LINK_ERRORS.has(req.body?.nativeLink?.outcome);
}

// Client-reported errors (React error boundaries, admin handler catches). There
// was no client-side error telemetry — render crashes and handler failures only
// hit console.error/alert and never reached production monitoring. Unauthenticated
// on purpose (an anonymous page like /admin/login can crash too) and tightly
// rate-limited.
//
// CRITICAL: this endpoint is PUBLIC, so EVERY field is attacker-controllable.
// Free-form error text can carry bearer tokens, card PANs/CVVs, SSNs, emails,
// phones, addresses, or names — regex scrubbing can never catch them all. So we
// do NOT forward any free-form string: each field is strictly transformed into a
// known non-sensitive shape (validated error name, allowlisted route root,
// context label, or native handoff labels) before it reaches Sentry.
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: (req) => (isRoutineNativeReport(req) ? 10 : 30),
  keyGenerator: (req) => `${isRoutineNativeReport(req) ? 'native-info' : 'error'}:${unauthenticatedAuthLimitKey(req)}`,
  standardHeaders: true,
  legacyHeaders: false,
});

// Reserve the original 60/min cross-user budget for actual errors. Routine
// native stages have their own smaller 20/min budget in the SAME limiter;
// ordinary app boots must not debit either error bucket and hide real crashes.
// All budgets are fixed regardless of caller-supplied platform/route labels.
const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: (req) => (isRoutineNativeReport(req) ? 20 : 60),
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: (req) => (isRoutineNativeReport(req) ? 'native-info' : 'global'),
});

// A JS error name. Identifier-shape checks still let attacker PII through (a
// person's name is identifier-shaped), so this is a strict allowlist of standard
// + common web error names; anything else collapses to "Error".
const ERROR_NAMES = new Set([
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'EvalError', 'URIError', 'AggregateError', 'DOMException', 'ChunkLoadError',
  'AbortError', 'NetworkError', 'TimeoutError', 'NotFoundError', 'SecurityError',
  'QuotaExceededError', 'NotAllowedError', 'InvalidStateError', 'DataError',
]);
const errorName = (value) =>
  (ERROR_NAMES.has(String(value || '')) ? String(value) : 'Error');

// Context is a FIXED, code-set label — a shape check alone still lets attacker
// text (e.g. "a4242424242424242") through on this public route, so collapse to a
// strict allowlist. New callers add their label here on purpose.
const CONTEXT_LABELS = new Set([
  'PageErrorBoundary',
  'banking:reconcile',
  'banking:download',
  'banking:payout',
]);
const contextLabel = (value) =>
  (CONTEXT_LABELS.has(String(value || '')) ? String(value) : undefined);

// Native links often fail without a JS exception. Accept only finite labels;
// neither a launch URL nor its token ever belongs in a diagnostic event.
const NATIVE_PLATFORMS = new Set(['ios', 'android']);
const NATIVE_LINK_SOURCES = new Set(['boot', 'launch', 'event']);
const NATIVE_LINK_OUTCOMES = new Set([
  'started', 'plugin-error', 'listener-ready', 'listener-error', 'lookup-timeout',
  'lookup-error', 'empty', 'superseded', 'received', 'rejected', 'replay-skipped',
  'storage-unavailable', 'already-current', 'navigation-requested', 'navigation-failed',
]);
const NATIVE_LINK_ROUTES = new Set(['home', 'shortlink', 'estimate', 'other', 'none']);
function captureNativeLink(value) {
  const { platform, source, outcome, route, target } = value || {};
  if (!NATIVE_PLATFORMS.has(platform) || !NATIVE_LINK_SOURCES.has(source)
    || !NATIVE_LINK_OUTCOMES.has(outcome) || !NATIVE_LINK_ROUTES.has(route)
    || !NATIVE_LINK_ROUTES.has(target)) return;

  Sentry.captureMessage(`Native link: ${outcome}`, {
    level: NATIVE_LINK_ERRORS.has(outcome) ? 'error' : 'info',
    fingerprint: ['native-link', platform, source, outcome],
    tags: {
      source: 'client',
      client_context: 'native-links',
      native_platform: platform,
      link_source: source,
      link_outcome: outcome,
      link_route: route,
      link_target: target,
    },
  });
}

// Known top-level route roots. The route is reduced to just its root so no token
// or injected value in the tail can persist; unknown roots become "other".
const ROUTE_ROOTS = new Set([
  'admin', 'tech', 'report', 'pest-report', 'lawn-report', 'estimate', 'pay',
  'receipt', 'track', 'contract', 'card', 'prep', 'rate', 'recap', 'review',
  'secure', 'reschedule', 'price-change', 'service-outlines', 'book', 'login',
]);
// Known admin/tech page names (the second path segment). A shape check (e.g.
// "lowercase letters + hyphens") is NOT safe on a public endpoint: an attacker
// can POST route=/admin/adambenetti or /tech/main-street — an identifier-shaped
// person-name or address that would then persist in Sentry as PII and spawn an
// unbounded set of fingerprints. So the segment must be a strict allowlist of
// real page names; anything else drops to the root. Sourced from ADMIN_NAV_ITEMS
// (client/src/config/adminNavigation.js) and the tech route set — a new page not
// yet listed here simply reports as its root (safe degradation), so update this
// when a page is added if per-page fingerprint granularity is wanted.
const PAGE_SEGMENTS = new Set([
  // admin
  'agent-estimate', 'agents', 'banking', 'billing-recovery', 'blog',
  'communications', 'compliance', 'contracts', 'customers', 'dashboard',
  'dispatch', 'email', 'equipment', 'inventory', 'invoices', 'knowledge',
  'lawn-assessments', 'more', 'newsletter', 'payers', 'pipeline', 'ppc',
  'price-match', 'pricing-logic', 'projects', 'referrals', 'reviews',
  'schedule', 'seo', 'service-library', 'settings', 'social-media', 'tax',
  'timetracking', 'tool-health', 'truck',
  // tech
  'field-lead', 'notifications', 'services', 'treatment', 'route', 'estimator',
  'protocols', 'recap', 'home', 'lawn-diagnostic', 'social-post',
]);
const routeLabel = (value) => {
  const path = String(value || '');
  if (!path.startsWith('/')) return undefined;
  const segs = path.split('/').filter(Boolean);
  const first = segs[0];
  if (!first) return '/';
  // admin/tech carry no path tokens — keep a safe page segment so distinct pages
  // (/admin/banking vs /admin/dashboard) fingerprint separately, but ONLY when
  // that segment is a known page name (attacker text collapses to the root).
  if (first === 'admin' || first === 'tech') {
    return segs[1] && PAGE_SEGMENTS.has(segs[1]) ? `${first}/${segs[1]}` : first;
  }
  return ROUTE_ROOTS.has(first) ? first : 'other';
};

// POST /api/client-errors  { name, context, route }, or
// { context: 'native-links', nativeLink: { platform, source, outcome, route, target } }
// componentStack is intentionally NOT accepted: React component names are
// unbounded, so on a public endpoint an attacker could inject a person's name as
// a fake "component". Only allowlisted/transformed fields are kept.
// Per-IP limiter FIRST so only requests that pass it debit the shared global
// bucket — otherwise one noisy IP could drain the all-caller quota with requests
// its own per-IP cap would have rejected anyway.
router.post('/', limiter, globalLimiter, (req, res) => {
  try {
    if (req.body?.context === 'native-links') {
      captureNativeLink(req.body.nativeLink);
      return res.status(204).end();
    }
    const { name, context, route } = req.body || {};
    const name_ = errorName(name);
    const context_ = contextLabel(context);
    const route_ = routeLabel(route);
    const err = new Error(name_);
    err.name = name_;
    Sentry.captureException(err, {
      // Every report is constructed at this one line, so without an explicit
      // fingerprint Sentry's default grouping collapses all client errors into a
      // single issue. Group by the bounded (name, context, route) instead so
      // distinct failure classes stay actionable.
      fingerprint: ['client-error', name_, context_ || 'none', route_ || 'none'],
      // context/route ride as tags, not just contexts: tags surface in alert
      // emails and the issue list, so an alert names the affected page without
      // opening the event. Safe as (indexed, bounded-cardinality) tags because
      // both values are strict allowlists above.
      tags: {
        source: 'client',
        client_context: context_ || 'none',
        client_route: route_ || 'none',
      },
      contexts: {
        client_error: { context: context_, route: route_ },
      },
    });
  } catch {
    /* telemetry ingestion must never 500 the caller */
  }
  res.status(204).end();
});

module.exports = router;
