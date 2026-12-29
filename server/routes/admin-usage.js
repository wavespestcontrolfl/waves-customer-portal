/**
 * Admin portal usage tracking — /api/admin/usage
 *
 * First-party replacement for the analytics /admin never gets (PostHog is
 * deliberately excluded from admin surfaces — see
 * client/src/lib/analytics/posthog.js). AdminLayoutV2 fires a
 * fire-and-forget POST /track on every admin route change; GET /summary
 * aggregates "what do I actually use, how often, and how do I get there"
 * for the Settings → Portal Usage tab.
 *
 * Privacy contract: rows are staff-only navigation metadata. page_key /
 * path / tab are validated against strict slug patterns server-side, so a
 * customer id, search string, or free text can never be persisted even by
 * a buggy or hostile client. stale_build and reload_hold describe the tab:
 * whether its build is not the one this server serves, and the code name of
 * what kept its last page move from reloading it (client/src/lib/portalReload.js),
 * kept only for a stale tab. A nightly read-only check reads them (owner
 * 2026-11-19, option A). opens is never stored: a known screen id and its
 * milliseconds go to the log, with no staff member on the line.
 */
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const { getTimingSummary } = require('../middleware/admin-timing');
const { parseETDateTime, etDateString, addETDays } = require('../utils/datetime-et');
const { servedPortalBuild, BOOT } = require('../middleware/portal-build-header');

router.use(adminAuthenticate, requireTechOrAdmin);

// Strict shapes — reject anything that isn't an obvious route slug. The
// client normalizes before sending; this is the backstop.
const PAGE_KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Applied AFTER stripIdSegments: every stored segment must be the exact
// ':id' placeholder or a lowercase route slug. An arbitrary colon segment
// (':john-smith') is NOT a placeholder and must not pass (Codex #2961 r8).
const PATH_RE = /^\/admin(?:\/(?::id|[a-z0-9]+(?:-[a-z0-9]+)*)){0,6}$/;
// Tabs are route-structure words: letter-first, lowercase, hyphenated.
// Digits-only ('5551234567') and underscore values ('john_smith') are not
// tabs anywhere in this app — reject them so a crafted ?tab= link followed
// by a staff member can't smuggle an identifier (Codex #2961 r4). Residual:
// a hyphenated lowercase word is shape-indistinguishable from a tab slug,
// same bounded residual as path route words.
const TAB_RE = /^(?=.{1,32}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
// Opaque-identifier backstop for tabs, mirroring the path-segment rule:
// safeTab lowercases before validating, so a 32-hex customer-facing token
// that happens to start with a letter passes TAB_RE — but no real tab slug
// is ≥20 chars AND digit-bearing, while lowercased hex tokens virtually
// always are (Codex #2961 r21). Mirrored client-side.
const TAB_OPAQUE_RE = /^(?=[a-z0-9-]*\d)[a-z0-9-]{20,}$/;
const SOURCES = new Set(['sidebar', 'tabbar', 'more', 'palette', 'load', 'in-app']);
// The tab's build tag, as vite.config.js writes it (portal-build-header.js).
const BUILD_RE = /^[a-f0-9]{8,64}$/i;
// Every code name a tab sends as reloadHold, and the only values stored: a
// slug-shaped name off this list could be an identifier. A name the list
// lacks reads as no name. The client drift test keeps it in step with
// client/src/lib/portalReload.js and the holds the client registers.
const RELOAD_BLOCKERS = new Set([
  // The page the tab loaded (pageLoadNote), page moves and the reload itself
  // (reloadBlockerAtMove, reloadForNewBuild).
  'first-page', 'reload-missed', 'admin-index', 'waves-admin', 'field-page', 'current',
  'never-heard', 'offline', 'no-signal', 'storage', 'reloaded', 'stalled', 'saving', 'request',
  // Holds (registerReloadHold, holdReloadWhileSending).
  'ask-draft', 'bank-import', 'bank-link', 'card-on-file-charge', 'card-payment',
  'cash-tender', 'check-tender', 'checkout-invoice-mint', 'dictation', 'email-draft',
  'estimate-send', 'in-person-card-handoff', 'invoice-send', 'mark-prepaid', 'note-photos',
  'misting-layout', 'photo-assessment', 'prepay-switch', 'prepay-switch-abort',
  'prepay-switch-collecting', 'prepay-switch-confirm', 'push-setup', 'recap-upload',
  'schedule-notice', 'staff-chat', 'tap-to-pay', 'text-attachment', 'text-draft', 'time-clock',
  'visit-step', 'visual-note', 'zone-map',
]);
const EVENT_TYPES = new Set(['page_view']);

// Mirror of the client normalizer's ID detection (lib/adminUsage.js). The
// privacy contract above must hold even against a regressed or hostile
// authenticated client, so raw identifiers are stripped HERE too, not just
// client-side (Codex #2961 r2). Opaque = ≥20 chars with at least one
// uppercase/digit/underscore — hyphenated lowercase route words
// ('pricing-reality-check') are route structure, not tokens.
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SEGMENT_RE = /^\d+$/;
const OPAQUE_SEGMENT_RE = /^(?=[A-Za-z0-9_-]*[A-Z0-9_])[A-Za-z0-9_-]{20,}$/;

function isIdSegment(seg) {
  return UUID_SEGMENT_RE.test(seg) || NUMERIC_SEGMENT_RE.test(seg) || OPAQUE_SEGMENT_RE.test(seg);
}

// Route STRUCTURE is lowercase slug words. Any segment that isn't (mixed
// case, underscores — 'John_Smith') is an identifier, whatever its length:
// the privacy backstop must hold against a regressed/hostile client, not
// just against the shapes our own client produces (Codex #2961 r3).
const ROUTE_WORD_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Registry of every admin page key: the first path segment of each route
// nested under /admin in client/src/App.jsx, plus 'dashboard' (the bare
// /admin index) and the canonicalized 'design-system'. A matching-pair
// payload ('/admin/alice-smith' + pageKey 'alice-smith') passes every SHAPE
// check — only a registry can tell route structure from a name, so unknown
// page keys are rejected outright (Codex #2961 r20). Kept in sync with the
// route table by the drift test in admin-usage-routes.test.js, which parses
// App.jsx — when you add an admin route, that test tells you to add it here.
const KNOWN_PAGE_KEYS = new Set([
  'accounting', 'ads', 'agent-decisions', 'agent-estimate', 'agents', 'alerts', 'approvals', 'auto-dispatch',
  'banking', 'bid-desk', 'bid-kit', 'bids', 'billing-recovery', 'blog', 'call-recordings', 'communications',
  'compliance', 'content-engine', 'content-registry', 'contracts',
  'credentials', 'customers', 'dashboard', 'data-hygiene', 'design-system',
  'discounts', 'dispatch', 'document-requests', 'documents', 'drafts', 'email',
  'equipment', 'equipment-calibration', 'estimates', 'fleet', 'health',
  'inventory', 'invoices', 'knowledge', 'lawn-assessment', 'lawn-assessments',
  'leads', 'mic-test', 'more', 'newsletter', 'payers', 'phone-numbers', 'pipeline',
  'ppc', 'price-change', 'price-match', 'pricing', 'pricing-logic',
  'pricing-reality-check', 'projects', 'rate-review', 'recruiting', 'referrals', 'revenue', 'reviews',
  'schedule', 'seo', 'service-library', 'settings', 'social-media', 'tax',
  'timetracking', 'today', 'tool-health', 'truck', 'turf-height', 'walkup-estimate',
  // Multi-line <Route\n path="…"> tags the old single-line scan skipped;
  // both are real admin pages that beacon (nesting-aware scan, PR #5573).
  'kb', 'lawn-protocol',
]);

// Deep path segments that are real route structure (the route table's
// static subpages — customers/duplicates, customers/new,
// estimates/:id/proposal, design-system/flags —
// plus the entity-subpage words retained from r3). ANY other segment after
// the page segment collapses to ':id': a route-word-shaped name
// ('/admin/settings/alice-smith') must not persist in the path column any
// more than in the page key (Codex #2961 r20 generalizes the r3
// entity-route rule to every route).
const KNOWN_SUBPAGE_WORDS = new Set([
  'new', 'import', 'map', 'directory', 'kanban', 'search', 'settings',
  'duplicates', 'proposal', 'flags',
  // /admin/today field workspace subpages (Codex #5573 r11).
  'tools', 'more', 'estimate', 'protocols', 'reference', 'documents', 'pay-growth', 'lawn-diagnostic', 'social-post',
]);

/** '/admin/customers/8f14…e9b1/notes' → '/admin/customers/:id/notes'.
 *  Returns null when the path isn't rooted at /admin. */
function stripIdSegments(path) {
  const segments = path.split('/').filter(Boolean);
  if (segments[0] !== 'admin') return null;
  const rest = segments.slice(1).map((seg, i, arr) => {
    if (seg === ':id') return seg; // already normalized by the client
    // The one real underscore-prefixed route family (/admin/_design-system,
    // incl. the mobile-linked flags page) canonicalizes to a trackable slug
    // instead of reading as an identifier. Mirrors the client normalizer.
    if (seg === '_design-system') return 'design-system';
    if (isIdSegment(seg)) return ':id';
    // Malformed segments ('leads?x=1') stay AS-IS so PATH_RE still rejects
    // the beacon — collapsing them to ':id' would launder junk into a
    // valid-looking path.
    if (!/^[A-Za-z0-9_-]+$/.test(seg)) return seg;
    if (!ROUTE_WORD_RE.test(seg)) return ':id'; // 'John_Smith', 'Acme' — not route structure
    if (i > 0 && !KNOWN_SUBPAGE_WORDS.has(seg)) return ':id'; // 'acme', 'alice-smith'
    return seg;
  });
  return `/admin${rest.length ? `/${rest.join('/')}` : ''}`;
}

// ET day expression for regularity counts. Constant string by construction —
// never interpolate request input into raw SQL.
const ET_DAY_SQL = "(created_at AT TIME ZONE 'America/New_York')::date";

// The two fields that describe the tab (client/src/lib/adminUsage.js), which
// never cost the page view: a value of the wrong shape is dropped. stale_build
// is null when either side has no build tag (a dev server, a tab from before
// the beacon sent one). reload_hold, the code name of what kept the tab's last
// page move from reloading it, is kept only for a stale tab, and only when it
// is on RELOAD_BLOCKERS. A server that started before the newest server the
// tab has heard from (`boot`, client/src/lib/portalVersion.js) may be an old
// one still draining during a deploy: its build may not be the live one, so
// both fields are unknown. When that newer server serves this server's build
// (`liveBuild`: a restart with no new build, or another replica), this
// server's build is the live one, and it judges.
function tabReloadFields(build, reloadHold, boot, liveBuild) {
  const served = servedPortalBuild();
  const sameBuild = typeof liveBuild === 'string' && liveBuild.toLowerCase() === served;
  const draining = typeof boot === 'number' && boot > Number(BOOT) && !sameBuild;
  const stale = !draining && typeof build === 'string' && BUILD_RE.test(build) && served ? build.toLowerCase() !== served : null;
  return { stale_build: stale, reload_hold: stale && RELOAD_BLOCKERS.has(reloadHold) ? reloadHold : null };
}

// How long the phone's bottom-tab screens took to open (client/src/hooks/useMobileTabTiming.js): a screen id and
// milliseconds, written to the log beside the slow requests. Like the fields above, a wrong shape is dropped.
const TIMED_SCREENS = new Set(['schedule', 'communications', 'pipeline', 'customers']);
const MAX_OPENS = 10;
function logScreenOpens(opens) {
  if (!Array.isArray(opens)) return;
  for (const open of opens.slice(0, MAX_OPENS)) {
    if (!TIMED_SCREENS.has(open?.screen) || !Number.isInteger(open.ms) || open.ms < 0 || open.ms > 30000) continue;
    logger.info('[admin-timing] screen open', { screen: open.screen, ms: open.ms });
  }
}

router.post('/track', async (req, res, next) => {
  try {
    const { pageKey, path, tab, source, eventType, build, boot, liveBuild, reloadHold, opens } = req.body || {};

    if (typeof pageKey !== 'string' || !PAGE_KEY_RE.test(pageKey) || isIdSegment(pageKey)) {
      return res.status(400).json({ error: 'Invalid pageKey' });
    }
    // path is REQUIRED: the real client always sends it, and a path-less
    // payload would bypass the path/key agreement below — the one remaining
    // way to smuggle a name-shaped key into the rankings (Codex #2961 r9).
    if (typeof path !== 'string' || path.length > 160) {
      return res.status(400).json({ error: 'Invalid path' });
    }
    const cleanPath = stripIdSegments(path);
    if (!cleanPath || !PATH_RE.test(cleanPath)) {
      return res.status(400).json({ error: 'Invalid path' });
    }
    // pageKey must agree with the sanitized path — otherwise a mismatched
    // payload ('alice-smith' + a customers path) could smuggle a
    // name-shaped key into the rankings despite the path being clean
    // (Codex #2961 r8). Mirrors the client: key = first path segment,
    // 'dashboard' for bare /admin.
    const derivedKey = cleanPath.split('/').filter(Boolean)[1] || 'dashboard';
    if (pageKey !== derivedKey) {
      return res.status(400).json({ error: 'pageKey does not match path' });
    }
    // Shape checks can't tell 'alice-smith' the person from 'alice-smith'
    // the page — only the route registry can. Unknown keys are rejected,
    // not collapsed: a path that matches no admin route is not a page view
    // (Codex #2961 r20).
    if (!KNOWN_PAGE_KEYS.has(derivedKey)) {
      return res.status(400).json({ error: 'Unknown page' });
    }
    if (tab != null && (typeof tab !== 'string' || !TAB_RE.test(tab) || TAB_OPAQUE_RE.test(tab))) {
      return res.status(400).json({ error: 'Invalid tab' });
    }
    if (source != null && !SOURCES.has(source)) {
      return res.status(400).json({ error: 'Invalid source' });
    }
    if (eventType != null && !EVENT_TYPES.has(eventType)) {
      return res.status(400).json({ error: 'Invalid eventType' });
    }

    await db('admin_usage_events').insert({
      technician_id: req.technicianId,
      event_type: eventType || 'page_view',
      page_key: pageKey,
      path: cleanPath,
      tab: tab || null,
      source: source || null,
      ...tabReloadFields(build, reloadHold, boot, liveBuild),
    });
    logScreenOpens(opens);
    res.status(204).end();
  } catch (err) { next(err); }
});

// GET /summary?days=30&scope=me|all
//
// scope=me (default): the requesting staff member's own usage.
// scope=all: everyone's usage combined — admin-only, since it exposes
// other staff members' activity.
router.get('/summary', async (req, res, next) => {
  try {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const scope = req.query.scope === 'all' ? 'all' : 'me';
    if (scope === 'all' && req.techRole !== 'admin') {
      return res.status(403).json({ error: 'Admin access required for scope=all' });
    }

    // Midnight ET, (days - 1) calendar days back — an N-day window that
    // includes today. Real Date object, never a naive ISO string (the
    // timestamptz window leak).
    const since = parseETDateTime(`${etDateString(addETDays(new Date(), -(days - 1)))}T00:00`);

    const base = () => {
      const q = db('admin_usage_events').where('created_at', '>=', since);
      if (scope === 'me') q.where('technician_id', req.technicianId);
      return q;
    };

    const [pageRows, sourceRows, tabRows, totals, userRows] = await Promise.all([
      base()
        .select('page_key')
        .count({ views: '*' })
        .countDistinct({ active_days: db.raw(ET_DAY_SQL) })
        .max({ last_used: 'created_at' })
        .groupBy('page_key')
        .orderBy([{ column: 'active_days', order: 'desc' }, { column: 'views', order: 'desc' }]),
      base()
        .select('page_key', 'source')
        .count({ views: '*' })
        .whereNotNull('source')
        .groupBy('page_key', 'source'),
      base()
        .select('page_key', 'tab')
        .count({ views: '*' })
        .whereNotNull('tab')
        .groupBy('page_key', 'tab'),
      base()
        .count({ views: '*' })
        .countDistinct({ active_days: db.raw(ET_DAY_SQL) })
        .first(),
      scope === 'all'
        ? db('admin_usage_events as e')
          .join('technicians as t', 't.id', 'e.technician_id')
          .where('e.created_at', '>=', since)
          .select('t.id', 't.name')
          .count({ views: '*' })
          .groupBy('t.id', 't.name')
          .orderBy('views', 'desc')
        : Promise.resolve(null),
    ]);

    // Null-prototype accumulators: page_key is client-influenced, and on a
    // plain object a key like 'constructor' resolves the INHERITED Object
    // constructor — `||=` keeps it, `.push` throws, and every summary in
    // the window 500s (Codex #2961 r4).
    const sourcesByPage = Object.create(null);
    for (const r of sourceRows) {
      (sourcesByPage[r.page_key] ||= Object.create(null))[r.source] = Number(r.views);
    }
    const tabsByPage = Object.create(null);
    for (const r of tabRows) {
      (tabsByPage[r.page_key] ||= []).push({ tab: r.tab, views: Number(r.views) });
    }
    for (const list of Object.values(tabsByPage)) {
      list.sort((a, b) => b.views - a.views);
    }

    res.json({
      windowDays: days,
      scope,
      since: since.toISOString(),
      totals: {
        views: Number(totals?.views || 0),
        activeDays: Number(totals?.active_days || 0),
      },
      pages: pageRows.map((r) => ({
        pageKey: r.page_key,
        views: Number(r.views),
        activeDays: Number(r.active_days),
        lastUsed: r.last_used,
        sources: sourcesByPage[r.page_key] || {},
        tabs: tabsByPage[r.page_key] || [],
      })),
      users: userRows
        ? userRows.map((r) => ({ name: r.name, views: Number(r.views) }))
        : undefined,
    });
  } catch (err) { next(err); }
});

// GET /api/admin/usage/timings — live in-memory p50/p95 latency and SQL query
// count summary per normalized /api/admin/* route template (admin-only, $0,
// zero customer data or query strings).
router.get('/timings', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const summary = getTimingSummary({
    sort: typeof req.query.sort === 'string' ? req.query.sort : 'impact',
    limit: req.query.limit,
  });
  return res.json(summary);
});

module.exports = router;
// Exposed for the App.jsx drift test only — the registry must track the
// client route table, and the test is what enforces that.
module.exports.KNOWN_PAGE_KEYS = KNOWN_PAGE_KEYS;
// Exposed for the client drift test of the reload blocker names, likewise.
module.exports.RELOAD_BLOCKERS = RELOAD_BLOCKERS;
