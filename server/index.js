// Validate managed local mode before loading instrumentation or integrations.
require('./config/load-env')();
// Sentry must be initialized before all other imports
require("./instrument.js");
// AI credit key pool (GATE_AI_CREDIT_KEYS, dark): wraps globalThis.fetch once, before any module builds an Anthropic client.
require('./services/llm/credit-key-pool').installCreditKeyPool();
// Names what freezes the server, one recording per release: it must start before the rest of the code loads.
if (process.env.NODE_ENV === 'production' && process.env.GATE_FREEZE_RECORDER !== 'false') require('./services/freeze-recorder').startFreezeRecorder();
const Sentry = require("@sentry/node");

// Prevent unhandled promise rejections from crashing the process
process.on('unhandledRejection', (reason, promise) => {
  console.error('[UNHANDLED REJECTION]', reason?.message || reason);
  Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)));
});
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err.message);
  Sentry.captureException(err);
  // Don't exit — let the process recover
});

const express = require('express');
const scheduledCron = require('./utils/scheduled-cron');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const path = require('path');

const config = require('./config');
const logger = require('./services/logger');
const { errorHandler, uploadHangUp, shouldCaptureSentryError, notFound } = require('./middleware/errors');
const { precompressedAssets } = require('./middleware/precompressed-assets');
const { initScheduledJobs, initBankingSync } = require('./services/scheduler');
const { checkBootSecrets } = require('./utils/boot-secret-check');
const { applySensitiveSpaHeaders } = require('./utils/sensitive-spa-headers');
const { REDACTED_COMBINED_LOG, registerRedactedTokens } = require('./utils/request-log-format');

// A placeholder or short JWT_SECRET refuses to start in production. A
// placeholder TERMINAL_HANDOFF_SECRET or BOUNCIE_WEBHOOK_SECRET only logs a loud
// error. Names only: never a secret value.
function assertSecretStrength() {
  const { fatal, warnings } = checkBootSecrets({ jwtSecret: config.jwt.secret, env: process.env });
  for (const warning of warnings) {
    if (config.nodeEnv === 'production') logger.error(`[startup] ${warning} — set a real value. Continuing.`);
    else logger.warn(`[startup] ${warning} — continuing (non-production).`);
  }
  if (!fatal.length) return;
  const message = `Weak secret(s): ${fatal.join('; ')}`;
  if (config.nodeEnv === 'production') {
    // Same reason as the missing-variable exit: the uncaughtException handler
    // never exits, so a throw here would leave a zombie process.
    console.error(`[startup] ${message} — refusing to start.`);
    logger.error(`[startup] ${message} — refusing to start.`);
    process.exit(1);
  }
  logger.warn(`[startup] ${message} — continuing (non-production).`);
}

// Fail closed on missing critical secrets in production. A missing JWT_SECRET
// would otherwise let the app boot and then break auth at runtime — jwt.sign
// throws on every request — instead of refusing to start. DATABASE_URL gets the
// same treatment so a misconfigured deploy fails loudly at boot, not on the
// first query. Non-production only warns so local dev/tests run without a full
// .env.
function assertRequiredSecrets() {
  // knexfile resolves Railway's alternate DB env shapes (DATABASE_PRIVATE_URL,
  // DATABASE_PUBLIC_URL, POSTGRES_URL, PG* vars) and backfills
  // process.env.DATABASE_URL as a require-time side effect — models/db pulls
  // it in moments later anyway. Trigger that resolution BEFORE deciding the
  // URL is missing, and check the post-resolution env var rather than the
  // config snapshot (which may have been cached before the backfill).
  require('./knexfile');
  const required = {
    JWT_SECRET: config.jwt.secret,
    DATABASE_URL: process.env.DATABASE_URL,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value || !String(value).trim())
    .map(([name]) => name);
  if (!missing.length) {
    assertSecretStrength();
    return;
  }
  const message = `Missing required environment variable(s): ${missing.join(', ')}`;
  if (config.nodeEnv === 'production') {
    // The global uncaughtException handler above deliberately never exits, so
    // a top-level throw here would be swallowed — leaving a zombie process
    // that logs once and never binds the port. Exit explicitly instead.
    console.error(`[startup] ${message} — refusing to start.`);
    logger.error(`[startup] ${message} — refusing to start.`);
    process.exit(1);
  }
  logger.warn(`[startup] ${message} — continuing (non-production).`);
}
assertRequiredSecrets();

// Route imports
const authRoutes = require('./routes/auth');
const serviceRoutes = require('./routes/services');
const scheduleRoutes = require('./routes/schedule');
const billingRoutes = require('./routes/billing-v2');
const notificationRoutes = require('./routes/notifications');
const requestRoutes = require('./routes/requests');
const bouncieRoutes = require('./routes/bouncie');
const lawnHealthRoutes = require('./routes/lawn-health');
const feedRoutes = require('./routes/feed');
const satisfactionRoutes = require('./routes/satisfaction');
const mistingSystemRoutes = require('./routes/misting-system');
const yardWrappedRoutes = require('./routes/yard-wrapped');
const propertyRoutes = require('./routes/property');
const customerPricingAiRoutes = require('./routes/customer-pricing-ai');
const referralRoutes = require('./routes/referrals-v2');
const promotionRoutes = require('./routes/promotions');
const documentRoutes = require('./routes/documents');
const trackingRoutes = require('./routes/tracking');
const adminAuthRoutes = require('./routes/admin-auth');
const adminPushRoutes = require('./routes/admin-push');
const adminCustomerRoutes = require('./routes/admin-customers');
const adminDashboardRoutes = require('./routes/admin-dashboard');
const adminEstimateRoutes = require('./routes/admin-estimates');
const adminServiceOutlineRoutes = require('./routes/admin-service-outlines');
const adminPropertyLookupRoutes = require('./routes/admin-property-lookup');
const estimatePublicRoutes = require('./routes/estimate-public');
const serviceOutlinePublicRoutes = require('./routes/service-outlines-public');
const publicQuoteRoutes = require('./routes/public-quote');
const publicPropertyLookupRoutes = require('./routes/public-property-lookup');
const adminReviewRoutes = require('./routes/admin-reviews');
const adminSettingsRoutes = require('./routes/admin-settings');
const adminBacklinkAgentRoutes = require('./routes/admin-backlink-agent-v2');
const adminImportRoutes = require('./routes/admin-import-sheets');
const propertyLookupV2Routes = require('./routes/property-lookup-v2');
const adminReferralRoutes = require('./routes/admin-referrals-v2');
const reviewsPublicRoutes = require('./routes/reviews-public');
const adminDispatchRoutes = require('./routes/admin-dispatch');
const adminVisitsRoutes = require('./routes/admin-visits');
const adminCommsRoutes = require('./routes/admin-communications');
const adminCommsAttachRoutes = require('./routes/admin-communications-attach');
const twilioWebhookRoutes = require('./routes/twilio-webhook');
const reportsPublicRoutes = require('./routes/reports-public');
const adminInventoryRoutes = require('./routes/admin-inventory');
const adminPriceMatchRoutes = require('./routes/admin-price-match');
const adminRebatesRoutes = require('./routes/admin-rebates');
const adminWorkflowRoutes = require('./routes/admin-workflows');
const adminAdsRoutes = require('./routes/admin-ads');
const adminSeoRoutes = require('./routes/admin-seo-v2');
const adminContentRoutes = require('./routes/admin-content-v2');
const adminKnowledgeRoutes = require('./routes/admin-knowledge');
const adminCsrRoutes = require('./routes/admin-csr');
const techKnowledgeRoutes = require('./routes/tech-knowledge');
const dispatchRoutes = require('./routes/dispatch');
const dispatchKnowledgeRoutes = require('./routes/knowledge');
const aiAssistantRoutes = require('./routes/ai-assistant');
const twilioVoiceWebhookRoutes = require('./routes/twilio-voice-webhook');
const adminReviewRequestRoutes = require('./routes/admin-review-requests');
const reviewPublicRoutes = require('./routes/review-public');
const adminIntelligenceBarRoutes = require('./routes/admin-intelligence-bar');
const adminAgentEstimateRoutes = require('./routes/admin-agent-estimate');
const toolHealthRoutes = require('./routes/tool-health');

const app = express();

const {
  estimateMarketingRedirectTarget,
  preserveOriginalQuery,
} = require('./config/estimate-marketing-redirects');

// Railway terminates TLS upstream and forwards via X-Forwarded-For.
// Trust a single proxy hop so express-rate-limit can key on the real client IP.
app.set('trust proxy', 1);

// =========================================================================
// MIDDLEWARE
// =========================================================================

// Security headers — CSP allows Google Fonts, APIs, and inline styles.
// The /book public booking page is iframe-embeddable on external sites,
// so it gets permissive frame-ancestors via a scoped middleware.
const cspDirectives = {
  defaultSrc: ["'self'"],
  // PostHog (*.posthog.com) is loaded only on the public funnel pages
  // (/book, /estimate, /pay) and only after consent — see the client's
  // PublicFunnelTracking. Listing the host here is harmless when no key is set.
  scriptSrc: ["'self'", "'unsafe-inline'", "https://maps.googleapis.com", "https://js.stripe.com", "https://static.cloudflareinsights.com", "https://*.posthog.com", "https://challenges.cloudflare.com", "https://cdn.plaid.com"],
  styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
  fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
  imgSrc: ["'self'", "https:", "data:", "blob:"],
  connectSrc: ["'self'", "https://fonts.googleapis.com", "https://fonts.gstatic.com", "https://maps.googleapis.com", "https://api.dataforseo.com", "https://fawn.ifas.ufl.edu", "https://generativelanguage.googleapis.com", "https://www.googleapis.com", "https://api.stripe.com", "https://*.posthog.com", "https://*.plaid.com"],
  // blob: — the customer portal's in-app document viewer renders Bearer-only
  // report PDFs through an iframe on a blob URL (Capacitor shell has no
  // download pipeline); blob frames are same-origin script-created only.
  frameSrc: ["'self'", "blob:", "https://www.google.com", "https://js.stripe.com", "https://hooks.stripe.com", "https://challenges.cloudflare.com", "https://cdn.plaid.com"],
  // Authenticated call recordings are fetched with a Bearer header and played
  // from short-lived, script-created Blob URLs (revoked when the player leaves).
  mediaSrc: ["'self'", "https:", "blob:"],
  // PostHog session replay records via a web worker created from a blob URL.
  workerSrc: ["'self'", "blob:"],
};

// Helmet's default COOP (same-origin) severs window.opener when a cross-origin
// popup returns, which breaks Stripe Financial Connections bank-OAuth flows
// (Capital One's popup could never hand its result back to the Payment Element).
// same-origin-allow-popups keeps isolation for our own windows while letting
// popups we open retain the opener link — Stripe's deployment-checklist value.
const crossOriginOpenerPolicy = { policy: 'same-origin-allow-popups' };

const strictHelmet = helmet({
  contentSecurityPolicy: { directives: cspDirectives },
  crossOriginOpenerPolicy,
});
const embedHelmet = helmet({
  contentSecurityPolicy: {
    directives: {
      ...cspDirectives,
      frameAncestors: ["'self'", "https:", "http://localhost:*"],
    },
  },
  frameguard: false, // disable X-Frame-Options so frame-ancestors governs embedding
  crossOriginOpenerPolicy,
});

// Website estimate embeds are restricted to the existing first-party fleet
// allowlist. Unlike the general /book embed, unrelated sites cannot frame a
// customer estimate. The query changes presentation only; token guards stand.
const websiteEstimateHelmet = helmet({
  contentSecurityPolicy: {
    directives: { ...cspDirectives, frameAncestors: ["'self'", ...require('./config/cors-origins').allowedOrigins] },
  },
  frameguard: false,
  crossOriginOpenerPolicy,
});

// First-party PostHog ingest proxy (/ingest/* → PostHog Cloud). Mounted
// ABOVE helmet, the CORS allowlist, and the body parsers on purpose: PostHog's
// own CORS headers must pass through untouched (spoke origins are not on the
// portal allowlist), helmet's same-origin CORP would refuse the hub's
// cross-origin load of /ingest/static/array.js, and the route buffers its own
// raw body. Dark until GATE_POSTHOG_INGEST_PROXY=true (404 otherwise).
app.use('/ingest', require('./routes/posthog-ingest'));

// Report ask privacy headers (no-store / noindex) before ANY response-producing
// middleware — CORS preflights, the global /api limiter, body-parser errors —
// so every response on those token routes carries them.
app.use('/api/reports', reportsPublicRoutes.reportsAskPrivacyHeaders);

app.use((req, res, next) => {
  // Only the /book HTML document needs frame-ancestors loosened
  // (query string is not part of req.path; handle trailing slash too)
  if (req.path === '/book' || req.path === '/book/') return embedHelmet(req, res, next);
  if (/^\/estimate\/[A-Za-z0-9_-]{15,64}\/?$/.test(req.path)
    && req.query.website === '1' && req.query.embed === '1'
    && require('./config/feature-gates').isEnabled('websiteQuoteBooking')) return websiteEstimateHelmet(req, res, next);
  return strictHelmet(req, res, next);
});

// Public lawn watering calculator (routes/public-watering-plan.js): while
// GATE_PUBLIC_WATERING_PLAN is dark EVERY request to the path, any method, gets
// the generic 404 here, BEFORE the wildcard CORS handler below (which would
// answer an OPTIONS preflight 204 with Access-Control-Allow-Origin: *), the
// global /api/ limiter (429) and the route's own limiter, so a probe cannot
// tell the surface exists.
app.use('/api/public/watering-plan', (req, res, next) => {
  if (!require('./config/feature-gates').publicWateringPlanLive()) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});
// New-home postcard page (GATE_MAIL_HOME_PAGE, dark): the WHOLE route is mounted here, BEFORE the wildcard CORS
// handler below, cors(), the global /api limiter and the body parsers, so every answer (the dark 404, the unknown-token
// 404, the page) leaves from one place with the same headers. Its guard (privacy headers; the generic 404 while dark,
// for any method but GET/HEAD and for a path that is not one page token) runs first, then its own 60-a-minute limiter.
// The page is same-origin (/h/:token), so it needs no CORS.
app.use('/api/public/home', require('./routes/mail-home-public').preLimiterGuard, require('./routes/mail-home-public'));
// The short typed address of a new home (GET /nh/<101-example>, printed on the postcard as gowavesfl.com/101-example):
// 302 to /h/<token>, or to the marketing site for anything else (gate off included).
app.use('/nh', require('./routes/mail-home-short-link'));
// Public, embeddable endpoints must be CORS-open to ANY origin and must answer
// their own preflights BEFORE the credentialed allowlist below — the cors()
// middleware terminates OPTIONS for non-allowlisted origins without an
// Access-Control-Allow-Origin header, which would break third-party embeds.
// (Approved public surface — see AGENTS.md.) Keep this above the global cors().
app.use(['/api/public/pest-forecast', '/api/public/yard-calendar', '/api/public/watering-plan', '/api/public/pest-pressure-index'], (req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  res.set('Access-Control-Max-Age', '86400');
  res.set('Vary', 'Origin');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// Ops-digest ingest (routes/ops-digest-ingest.js): unobservable-when-dark,
// mounted ABOVE the global cors() (which would answer an OPTIONS preflight
// 204 on its own), the global /api/ limiter (429) and the body parsers
// (400/413) — while OPS_DIGEST_INGEST_TOKEN is unset EVERY request to the
// path, any method, gets the generic unknown-route 404 (codex P0 r1/r4 on
// #4392). Token-route privacy baseline (no-store, noindex, no-referrer) is
// stamped first so the dark 404 carries it too; the router chain re-stamps
// for the authenticated outcomes. The router's own darkUnlessConfigured
// stays as the in-router layer; this one runs first.
app.use('/api/ops/digest', require('./middleware/no-store').noStore, (req, res, next) => {
  if (!process.env.OPS_DIGEST_INGEST_TOKEN) {
    // middleware/errors.js notFoundBody — the one formatter, so this stays
    // indistinguishable from an unknown route while dark.
    return res.status(404).json(require('./middleware/errors').notFoundBody(req));
  }
  next();
});

// Social series intake (routes/social-series-ingest.js): same unobservable-
// when-dark mount as the ops-digest one above — while SOCIAL_SERIES_INGEST_TOKEN
// is unset EVERY method and path under /api/social/series (OPTIONS included)
// reads the generic unknown-route 404, above cors(), the global limiter and
// the body parsers.
app.use('/api/social/series', require('./middleware/no-store').noStore, (req, res, next) => {
  if (!process.env.SOCIAL_SERIES_INGEST_TOKEN) {
    return res.status(404).json(require('./middleware/errors').notFoundBody(req));
  }
  next();
});

// Anonymous, cookie-free blog read-depth beacon (owner-approved 2026-09-27,
// "E2: cookie-free read-depth counts") — routes/public-blog-read-depth.js.
// The WHOLE router (no-store headers, dark-gate 404, its own per-IP limiter,
// capped text-body parse, terminal 404) is mounted ABOVE the global cors()
// below — which would otherwise answer an allowed-origin OPTIONS preflight
// with 204 while the route is dark (codex P0 r1 on #5022) — and above the
// global `/api/` limiter and body parsers, so a dark probe of any method
// only ever sees the generic unknown-route 404 and a reader's beacons never
// spend the budget quote-form or booking calls need. The router terminates
// every request it receives, so nothing falls through to the request
// logger further down. Beacons are no-cors `text/plain` POSTs whose
// response the page never reads, so this route sets no CORS headers.
app.use('/api/public/blog-read-depth', require('./routes/public-blog-read-depth'));

// Anonymous, cookie-free quote-form and quiz step counter — a near copy of
// the read-depth beacon above (routes/public-form-steps.js). Same position
// rules: ABOVE the global cors(), the `/api/` limiter and the body parsers,
// its own per-IP limiter and capped text parse, terminal 404, no CORS
// headers. No gate: it only counts anonymous daily totals and cannot message,
// charge, reprice, delete data or spend money.
app.use('/api/public/form-steps', require('./routes/public-form-steps'));

// First-party paid Google Ads click logger (owner-approved 2026-12-17,
// "build both, use fable and astra as advisors") — routes/public-visit-check.js.
// Neutral path avoids ad-blocker filters. Mounted ABOVE global cors(), global
// `/api/` limiter, and global body parsers; dark behind GATE_AD_PAID_CLICKS
// (generic 404 before limiter/parser while off); ends in a terminal 404.
app.use('/api/public/visit-check', require('./routes/public-visit-check'));

// Amazon Business sends a filled cart back here, as a form post from amazon.com in the staff member's browser
// (GATE_AMAZON_PUNCHOUT, dark) — routes/amazon-cart-return.js. Whole router above cors() (which would answer for the
// foreign origin), the global limiter and the body parsers; it answers every request itself.
app.use('/api/public/amazon-cart', require('./routes/amazon-cart-return'));

// /book "Can't find a time?" preferred-time request (GATE_BOOK_PREFERRED_TIME,
// dark). The guard (no-store/noindex/no-referrer headers + the generic
// unknown-route 404 while the gate is off) is mounted ABOVE the global cors()
// (an allowed-origin OPTIONS preflight would answer 204 while dark), the global
// `/api/` limiter (429) and the body parsers (400/413) — the same position the
// other dark public routes use (codex P0 r1 on #5399). The route re-runs it.
app.use('/api/booking/preferred-time', ...require('./routes/booking').preferredTimePreParserGuard);

// Commands from the glasses (GATE_GLASSES_COMMANDS, dark): headers and the dark 404, in the same position.
app.use('/api/glasses', ...require('./routes/glasses-commands').glassesDarkGuard);

// Ahead of every staff route: a 502 or 504 would reach staff without its reason.
app.use(['/api/admin', '/api/tech', '/api/ai/admin'], require('./middleware/keep-error-reason').keepErrorReason);

// Staff two-step code step (GATE_ADMIN_MFA, dark): no-store/noindex headers
// and the generic unknown-route 404 while the gate is off, mounted in the same
// position — above cors(), the global `/api/` limiter, the login limiter and
// the body parsers. The route re-runs it.
app.use('/api/admin/auth/login/mfa', ...require('./middleware/staff-mfa-guard').loginMfaPreParserGuard);

// Signed satellite image proxy (lead-form lookup, service report, portal
// station map): serves Google imagery WITHOUT the server Maps key ever
// reaching a customer. Mounted ABOVE the global cors() (which would otherwise
// answer an OPTIONS preflight with a bare 204 before this router's limiter and
// privacy headers ran), the global `/api/` limiter and the body parsers. The
// router stamps its privacy headers + its own limiter on every request under
// the mount and ends in a terminal generic 404, so nothing falls through.
// <img> loads need no CORS headers, so this route sets none.
app.use('/api/public/map-image', require('./routes/public-map-image'));

// Typed-decision labeler token (X-Labeler-Token): its own router, mounted ABOVE
// the global cors() (an allowed-origin OPTIONS would answer 204), the global
// `/api/` limiter and the body parsers (Codex #5677 r1–r2). A request without
// the header falls straight through to the admin router below; one with it is
// answered here (generic 404, or the label write behind its own limiter and
// parser). See docs/public-route-contracts.md "Typed-decision labeler token".
app.use('/api/admin/typed-decisions', require('./routes/typed-decisions-labeler'));

// Chrome extension bug identifier (routes/public-bug-id-extension.js): while
// GATE_BUG_ID_EXTENSION is dark EVERY request, any method, gets the generic
// 404 here — ABOVE the global cors() (which would answer an OPTIONS preflight
// 204), the global /api/ limiter and the 50 MB photo parser — so a probe never
// sees a 204 or a 429 and never costs parse work (Codex #7294 r1).
app.use('/api/public/bug-id-extension', (req, res, next) => {
  if (!require('./config/feature-gates').bugIdExtensionLive()) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});

// Job offer family (routes/public-careers-offer.js, GATE_JOB_OFFERS): privacy headers on EVERY answer, then the dark
// gate — both ABOVE the global cors() (which would answer an OPTIONS preflight 204 on its own) and the global /api/
// limiter (429), so while the gate is off every request, any method, is the generic 404 with no-store/noindex.
app.use('/api/public/careers/offer', require('./middleware/no-store').noStore);
app.use('/api/public/careers/offer', (req, res, next) => {
  if (!require('./config/feature-gates').isEnabled('jobOffers')) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});
// Interview self-scheduling family (GATE_RECRUITING_COMMS) and careers intake
// (GATE_JOB_APPLICATIONS): mounted ABOVE cors() and the global /api/ limiter
// too, so dark OPTIONS preflights answer 404 (with no-store on /interview)
// instead of 204. Issued /interview and /offer links stay live when intake
// closes (boundary-matched, case-insensitive).
app.use('/api/public/careers/interview', require('./middleware/no-store').noStore);
app.use('/api/public/careers', (req, res, next) => {
  if (/^\/interview(\/|$)/i.test(req.path)) return next();
  if (/^\/offer(\/|$)/i.test(req.path)) return next();
  if (!require('./config/feature-gates').isEnabled('jobApplications')) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});
app.use('/api/public/careers/interview', (req, res, next) => {
  if (!require('./config/feature-gates').isEnabled('recruitingComms')) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});

// CORS — allow frontend dev server and production domain
const { allowedOrigins } = require('./config/cors-origins');
app.use(cors({
  origin: allowedOrigins,
  credentials: true,
}));

// Phase-B Staff maintenance interlock. This must run before every API route,
// rate limiter, and body parser so login, timer writes, and Staff bearer tokens
// on otherwise-public routes all fail closed with the same response.
const {
  isStaffMaintenanceEnabled,
  staffMaintenance,
} = require('./middleware/staff-maintenance');
app.use(staffMaintenance);

// Rate limiting — key generator shared with route-level limiters (JWT subject
// when authenticated, /64-collapsed IP otherwise; full rationale in the module).
const {
  rateLimitKey,
  unauthenticatedAuthLimitKey,
  isClaudeKeyRequest,
} = require('./middleware/rate-limit-key');

const limiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.max,
  message: { error: 'Too many requests, please try again later.' },
  keyGenerator: rateLimitKey,
  // Newsletter event click-throughs are carved out: their contract is
  // "never block the reader" (a shared scanner/NAT hitting the global
  // window must not turn email links into 429 JSON). The route enforces
  // its own soft ATTRIBUTION budget and always redirects.
  skip: (req) => process.env.NODE_ENV !== 'production'
    || (req.method === 'GET' && String(req.originalUrl || '').startsWith('/api/public/newsletter/e/'))
    // The owner's Claude key is unlimited (owner 2026-12-28).
    || isClaudeKeyRequest(req),
});
// The disabled payer-statement-pay surface must ALWAYS look like Not Found —
// even ahead of the global /api/ limiter — so an IP that already exhausted the
// app-wide limit can't observe the surface via a 429 (contract: 404 + noStore/noindex
// when GATE_PAYER_STATEMENTS is off, B-55).
app.use('/api/pay/statement', require('./routes/pay-statement').statementDarkPreGuard);
// Dark photo-assessment funnels carry the same unobservable-when-dark
// contract: while the gate is off the surface must read 404 even for an IP
// that already exhausted the global /api/ limiter (a 429 would reveal it).
app.use('/api/public/lawn-assessment', (req, res, next) => {
   
  if (!require('./config/feature-gates').isEnabled('lawnAssessmentMagnet')) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});
app.use('/api/public/pest-identifier', (req, res, next) => {
  // Tokenized report READS stay available while the funnel is dark — sent
  // reports are owner-initiated communications (admin manual send), and an
  // invalid token 404s exactly like the dark surface (see the matching
  // carve-out in routes/public-pest-identifier.js).
  if (req.method === 'GET' && /^\/[a-f0-9]{32}\/?$/.test(req.path)) return next();
   
  if (!require('./config/feature-gates').isEnabled('pestIdentifier')) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});
// The AI-content-report surface (default ON — MS Store policy 11.16 needs it
// live; GATE_AI_CONTENT_REPORT=false kills it) carries the same contract:
// while dark it must read 404 even for an IP that already exhausted the
// global /api/ limiter. Mirrors requireAiContentReport in routes/ai-assistant.js.
app.use('/api/ai/chat/report', (req, res, next) => {
  if (process.env.GATE_AI_CONTENT_REPORT === 'false') {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});
// Secure-card privacy headers must survive EVERY outcome — including the
// GLOBAL /api limiter's 429s, which fire before the router's own header
// middleware can run (Codex #2771 r7). Scoped ahead of the limiter; the
// route's middleware still covers everything downstream.
app.use('/api/public/secure-card', (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Robots-Tag', 'noindex');
  next();
});
// Book at the Table (GATE_IN_PERSON_CARD): while dark, POST /:token/accept-terms (and POST /:token/select-plan
// while GATE_SECURE_PLAN_CHOICE is off) is a uniform 404 before the global limiter and the body parsers, never a 429/413/400
// (privacy headers are already set above). Call-time gate read. Case-insensitive, as
// Express routing is: /ACCEPT-TERMS reaches the same route.
app.use('/api/public/secure-card', (req, res, next) => {
  if (req.method === 'POST' && /^\/[^/]+\/accept-terms\/?$/i.test(req.path)
    && !require('./config/feature-gates').inPersonCardLive()) {
    return res.status(404).json({ error: 'Not found' });
  }
  // Plan choice (GATE_SECURE_PLAN_CHOICE): same reason, same body.
  if (req.method === 'POST' && /^\/[^/]+\/select-plan\/?$/i.test(req.path)
    && !require('./config/feature-gates').isEnabled('securePlanChoice')) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});
// Live-tracking pre-parser guard (middleware/track-public-preparser.js):
// privacy headers on every outcome incl. the GLOBAL /api limiter's 429s
// (same reasoning as secure-card above), and POST /:token/view's malformed-
// token 404 + body-ignore decided before the shared body parsers.
app.use('/api/public/track', require('./middleware/track-public-preparser').trackPublicPreparser);
// Digital business card (/api/card/:token, wallet.pkpass, contact.vcf): privacy
// headers ahead of the global /api limiter so 404s and 429s carry them too.
app.use('/api/card', require('./middleware/no-store').noStore);
// Email resubscribe confirm link: privacy headers on every outcome (the GLOBAL /api
// limiter's 429s and the body parsers' 400s included) and generic 404 on undecodable paths
// before Express param decoding (same reasoning as secure-card above).
app.use('/api/public/email-resubscribe', require('./routes/public-email-resubscribe').preParserGuard);
// Public "Already handled / close my file" confirmation link from new_lead drip emails
// (GATE_NEW_LEAD_DRIP_EXTENDED): uniform 404 + privacy headers while dark, read-only GET.
app.use('/api/public/lead-drip', require('./routes/public-lead-drip').preParserGuard);
// The public agent surfaces (MCP + A2A) carry the same unobservable-when-
// dark contract as the funnels above: while their gates are off they must
// read 404 even for an IP that already exhausted the global /api/ limiter
// (a 429 would reveal the route exists). The full guard chains (gate +
// per-surface limiter + capped parse) still run at their pre-parser mounts
// further down.
app.use('/api/public/mcp', (req, res, next) => {
  if (!require('./config/feature-gates').isEnabled('mcpPublic')) {
    return res.status(404).json({ error: 'not found' });
  }
  next();
});
app.use('/api/public/a2a', (req, res, next) => {
  if (!require('./config/feature-gates').isEnabled('a2aPublic')) {
    return res.status(404).json({ error: 'not found' });
  }
  next();
});
// Consultation booking page (routes/inspection-public.js): same
// unobservable-when-dark contract as the public MCP/A2A guards above — ahead
// of the global /api limiter and JSON parsing, so while
// GATE_LEAD_INSPECTION_LINK is off every request is a uniform 404, never a
// 429/413/400 (Codex #4737 r2 P0). Call-time gate read.
// Privacy headers first (Codex #4737 r4 P0), exactly as the careers
// interview surface does: the dark 404 and any global-limiter 429 for a
// bearer-token URL still carry Cache-Control/X-Robots-Tag/Referrer-Policy.
app.use('/api/public/inspection', require('./middleware/no-store').noStore);
app.use('/api/public/inspection', (req, res, next) => {
  if (!require('./config/feature-gates').leadInspectionLinkLive()) {
    return res.status(404).json({ error: 'not_found' });
  }
  // A token that is not even validly SIGNED is a uniform 404 here, before
  // the global limiter and body parsers (Codex #4737 r5 P0). Expiry is not
  // checked here (nowSec 0) — an expired-but-genuine link still reaches the
  // router, which answers GET { state: 'expired' }.
  let token = String(req.path || '').split('/').filter(Boolean)[0] || '';
  try { token = decodeURIComponent(token); } catch { token = ''; }
  // GET keeps an expired-but-genuine link alive for its { state: 'expired' }
  // page (signature only, nowSec 0); every other method needs a LIVE token
  // here, before parsing (Codex #4737 r6 P0).
  const { verifyLeadConsultationToken } = require('./utils/lead-consultation-token');
  const live = req.method === 'GET' ? verifyLeadConsultationToken(token, 0) : verifyLeadConsultationToken(token);
  if (!token || !live) {
    return res.status(404).json({ error: 'not_found' });
  }
  next();
});
// "Book a free Waves Assessment first" from an estimate (routes/estimate-assessment-public.js): the inspection
// guard's contract above. Privacy headers first, then while the path's token is not an estimate token, every request
// is a uniform 404 before the global limiter and the body parsers.
app.use('/api/public/estimate-assessment', require('./middleware/no-store').noStore);
app.use('/api/public/estimate-assessment', (req, res, next) => {
  let token = String(req.path || '').split('/').filter(Boolean)[0] || '';
  try { token = decodeURIComponent(token); } catch { token = ''; }
  if (!require('./routes/estimate-public').ESTIMATE_TOKEN_RE.test(token)) return res.status(404).json({ error: 'not_found' });
  next();
});
// Appointment and re-service links: dark application requests must reach
// their 404 before the shared API limiter or body parsers can answer. Keep
// CORS and the Staff maintenance interlock above these guards; the routers
// retain their own gates and all enabled-feature rate limits.
app.use('/api/public/appointment', require('./middleware/no-store').noStore, (req, res, next) => {
  if (process.env.GATE_APPOINTMENT_PAGE !== 'true') {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});
// The visit-prep photos sub-gate + token-shape check (the router's own
// definition, mounted here a second time): a dark or malformed photos
// request must 404 BEFORE the shared express.json/urlencoded parsers below,
// which would otherwise answer an oversized or malformed application/json
// body with their own 413/400 first (Codex #5176 r1 P0).
app.use('/api/public/appointment', require('./routes/appointment-public').visitPrepPreParserGuard);
app.use('/api/public/reservice', require('./middleware/no-store').noStore, (req, res, next) => {
  if (!require('./config/feature-gates').isEnabled('reserviceSelfServe')) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});
// Re-service photo uploads (GATE_VISIT_PREP_PHOTOS): same pre-parser 404 as
// the appointment route's visitPrepPreParserGuard above.
app.use('/api/public/reservice', require('./routes/reservice-public').reservicePhotosPreParserGuard);
app.use('/api/public/reschedule', require('./middleware/no-store').noStore);
app.use('/api/public/estimates', require('./middleware/no-store').noStore);
app.use('/api/visit-summary', require('./middleware/no-store').noStore);
// Token-keyed public review routes: stamp privacy headers before the global
// /api limiter (429) and rejectUndecodablePath (404) so bearer tokens are never cached.
app.use('/api/rate', require('./middleware/no-store').noStore);
app.use('/api/review', require('./middleware/no-store').noStore);
// Tap to Pay card save (GATE_TAP_SAVE_CARD): these three answers carry a
// SetupIntent client secret, a terminal bearer token, a customer name or the
// saved card's details. Privacy headers land BEFORE the mint's dark-gate 404,
// the global /api limiter (429) and the body parsers (400/413), so no outcome
// is cacheable. The router re-stamps them (docs/public-route-contracts.md).
app.use([
  '/api/stripe/terminal/save-card-handoff',
  '/api/stripe/terminal/validate-save-card-handoff',
  '/api/stripe/terminal/complete-setup',
], require('./middleware/no-store').noStore);
// The mint alone is dark behind GATE_TAP_SAVE_CARD: the generic unknown-route
// 404 lands here, after the privacy headers and BEFORE the global limiter (429)
// and the body parsers (400/413), so a probe never sees a revealing status.
// Validation and completion stay open for handoffs already issued. The route
// re-runs the same gate.
app.use('/api/stripe/terminal/save-card-handoff', (req, res, next) => {
  if (!require('./config/feature-gates').isEnabled('tapSaveCard')) {
    return res.status(404).json(require('./middleware/errors').notFoundBody(req));
  }
  return next();
});

// Estimate map-image proxy: privacy headers + the dark overlay 404 must land
// BEFORE the global limiter, or an over-budget IP gets a 429 (and no
// no-store/CORP) from a route that is supposed to be dark / generic.
app.use('/api/estimates', estimatePublicRoutes.mapImagePreGuard);
// Accept-card phone capture: the same reason. Its privacy headers and its gate-off 404 land before the global limiter.
app.use('/api/estimates', estimatePublicRoutes.contactPhonePreGuard);
// Commercial proposal signing (GATE_COMMERCIAL_PROPOSAL_SIGN): same reason. Privacy headers and the dark gate's generic 404 land before the global limiter.
app.use('/api/estimates', estimatePublicRoutes.commercialAgreementPreGuard);
// Florida consumer notice: same reason, same shape.
app.use('/api/estimates', estimatePublicRoutes.consumerNoticePreGuard);
// Commercial first visit picker: same reason, same shape.
app.use('/api/estimates', estimatePublicRoutes.commercialFirstVisitPreGuard);
// First-visit request (GATE_ESTIMATE_APPROVE_PREFERRED_TIME): same reason, same shape.
app.use('/api/estimates', estimatePublicRoutes.firstVisitRequestPreGuard);
// Dark estimate routes whose gate is read in the handler (referral-link, measurement-review, extension-request, service-opt-out,
// change-request, promo-code, the service-details and warranty-comparison PDFs): same reason, one table in estimate-public.js.
app.use('/api/estimates', estimatePublicRoutes.darkEstimateRoutePreGuard);
// Spoken questions on an estimate (GATE_ESTIMATE_ASK_VOICE): same reason.
app.use('/api/public/estimates', require('./routes/estimate-ask-voice-public').darkPreGuard);
// Public moving page (/api/public/moving/:token): privacy headers land BEFORE
// rejectUndecodablePath (404) and the global /api/ limiter (429), matching
// secure-card so bearer tokens are never cached or leaked via Referer.
app.use('/api/public/moving', (req, res, next) => {
  res.set({
    'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
  });
  return next();
});
// A token path segment that does not percent-decode answers the mount's generic unknown-token 404 here, before the global limiter,
// instead of Express's param-decode error (the error handler logs the raw segment and answers 500). After the estimate header
// guards above (they match the raw path and never decode), so that 404 carries their headers; the secure-card and moving privacy
// headers are stamped by their mounts just above.
app.use(['/api/estimates', '/api/pay', '/api/public/secure-card', '/api/public/careers/interview', '/api/public/careers/offer', '/api/public/moving', '/api/public/estimates', '/api/public/reschedule', '/api/public/reservice', '/api/rate', '/api/review'], require('./middleware/reject-undecodable-path').rejectUndecodablePath);

// Invoice pay page promo code (GATE_PAY_PROMO_CODE) and plan choice (GATE_PAY_PLAN_CHOICE): the dark 404 lands before the global limiter.
app.use('/api/pay', require('./routes/pay-v2').darkRoutePreGuard);
// The reschedule page's request box (GATE_RESCHEDULE_REQUEST_BOX): 404 while dark, ahead of the global limiter.
app.use('/api/public/reschedule', require('./routes/reschedule-public').requestBoxPreGuard);
// Dark watchdog lane (GATE_HERMES_WATCHDOG): its own 404 lands before the global limiter.
app.use('/api/integrations/watchdog-worker', require('./routes/integrations-watchdog-worker').watchdogGate);
// Staff roof read (GATE_ROOF_ENTRY_READ): the router's own first middleware, answered here before the global limiter.
app.use('/api/admin/roof-entry-read', require('./routes/admin-roof-entry-read').gateOn);
// Customer profile edit (GATE_CUSTOMER_PROFILE_EDIT): both routes answer the dark 404 here, before the global limiter.
app.use('/api/customer/profile', require('./routes/customer-profile').gateOn);
// Public experiment exposure intake (GATE_GROWTHBOOK): POST /exposure only (any case, repeated or trailing slashes); GET /status stays open.
app.use('/api/public/experiments', require('./routes/experiments-public').exposureDarkGuard);
// Customer Photo ID (GATE_CUSTOMER_PHOTO_ID): the gate answers before the global limiter and the parsers (requireCustomerPhotoIdGateOpen, defined below).
app.use('/api/photo-id', requireCustomerPhotoIdGateOpen);

app.use('/api/', limiter);

// Stricter rate limit for auth endpoints
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 attempts per window
  message: { error: 'Too many login attempts, please try again in 15 minutes.' },
  // These routes are unauthenticated. Ignore any attached JWT so a caller
  // cannot mint extra buckets, while still collapsing IPv6 clients by /64.
  keyGenerator: unauthenticatedAuthLimitKey,
});
app.use('/api/auth/send-code', authLimiter);
app.use('/api/auth/verify-code', authLimiter);
app.use('/api/admin/auth/login', authLimiter);

// Public, unauthenticated surfaces that hit paid third-party APIs get tight
// per-IP caps on top of the global limiter so a bot flood can't run up spend.
// Lead intake fires Twilio SMS (new-lead alerts + customer confirmations); the
// estimators call Google Maps + AI per lookup. Keyed like the global limiter
// (IP fallback for no-auth traffic) and skipped outside production so local
// dev and tests aren't throttled.
const leadIntakeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 15,
  message: { error: 'Too many submissions, please try again later.' },
  keyGenerator: rateLimitKey,
  skip: () => process.env.NODE_ENV !== 'production',
});
const paidEstimatorDailyLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000, // 24 hours
  max: 60,
  message: { error: 'Daily limit reached, please try again tomorrow.' },
  keyGenerator: rateLimitKey,
  skip: () => process.env.NODE_ENV !== 'production',
});
// Ask Waves chat: every accepted /message turn is a paid LLM call (OpenAI,
// then Anthropic fallback), so the 30/15min in-route limiter gets a daily
// ceiling on top — same spend rationale as paidEstimatorDailyLimiter, higher
// cap because a real quote conversation is many turns while an estimator
// session is one lookup. Counts ONLY requests that can actually reach the
// model: a plausible POST /message body with the gate on. GET /status
// (page-view gate check), non-POST scanner probes, dark-launch probes while
// GATE_ASK_WAVES is off, and empty/oversized bodies (the route 400s them
// before any model call — shared isPlausibleMessageBody check) all resolve
// without an LLM call, so none of them may burn the paid budget for a
// shared/NAT'd IP and 429 later real turns.
const askWavesDailyLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000, // 24 hours
  max: 120,
  message: { error: 'Daily limit reached — call (941) 297-5749 and a real person will help right away.' },
  keyGenerator: rateLimitKey,
  skip: (req) => process.env.NODE_ENV !== 'production'
    || req.method !== 'POST'
    || !/^\/message\/?$/.test(req.path)
    || !require('./config/feature-gates').isEnabled('askWaves')
    || !require('./routes/public-ai-intake').isPlausibleMessageBody(req.body),
});
// Photo-assessment lead magnets (lawn-assessment + pest-identifier): each
// accepted /analyze is a paid dual-model vision call, so both funnels share one
// daily ceiling on top of their 5/hr in-route limiters — same spend rationale
// as paidEstimatorDailyLimiter. Counts ONLY POSTs to /analyze with the owning
// feature gate on; claim submits, tokenized report reads, and dark-launch
// probes while the gate is off resolve without a model call and never burn the
// paid budget for a shared/NAT'd IP.
const photoAssessmentDailyLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000, // 24 hours
  max: 40,
  message: { error: 'Daily limit reached — call (941) 297-5749 and a real person will help right away.' },
  keyGenerator: rateLimitKey,
  skip: (req) => process.env.NODE_ENV !== 'production'
    || req.method !== 'POST'
    || !/^\/analyze\/?$/.test(req.path)
    || !require('./config/feature-gates').isEnabled(
      String(req.baseUrl || '').includes('pest-identifier') ? 'pestIdentifier' : 'lawnAssessmentMagnet',
    )
    // Only requests that could reach a paid vision call burn the budget —
    // malformed/empty floods and honeypot trips are rejected without a model
    // call and must not 429 real prospects behind a shared IP.
    || !require('./routes/public-lawn-assessment').isPlausibleAnalyzeBody(req.body),
});

// Body parsing
// Stripe webhook must use raw body for signature verification — mount BEFORE json parser
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }), require('./routes/stripe-webhook'));
// SendGrid event webhook verifies an ECDSA signature over the raw body — same reason, mount BEFORE json parser.
// The route attaches its own express.raw() so it only consumes the raw body for its own path.
app.use('/api/webhooks/sendgrid', require('./routes/webhooks-sendgrid'));
// Resend event webhook (placeholder — wired for migration). Same raw-body
// reason as SendGrid; verifies a Svix HMAC-SHA256 signature.
app.use('/api/webhooks/resend', require('./routes/webhooks-resend'));

// Staff authentication is unauthenticated by definition and accepts only
// tiny credential payloads. Parse/cap it before the legacy 50 MB global body
// parsers so login/reset floods cannot force large JSON parsing work.
const { staffAuthBodyParsers } = require('./middleware/staff-auth-body');
app.use('/api/admin/auth', ...staffAuthBodyParsers);

// Ops-digest ingest: dark 404 → limiter → bearer auth → 1 MB JSON parse,
// all BEFORE the global body parsers, so an unauthenticated caller can
// never reach a 400/413 (routes/ops-digest-ingest.js ingestPreParsers).
app.use('/api/ops/digest', ...require('./routes/ops-digest-ingest').ingestPreParsers);

// Social series intake: dark 404 → limiter → bearer auth → the path's capped
// parse (64 MB raw media, 256 KB JSON), all BEFORE the global body parsers
// (routes/social-series-ingest.js ingestPreParsers).
app.use('/api/social/series', ...require('./routes/social-series-ingest').ingestPreParsers);

// MCP knowledge endpoint: authenticate (403/503/401 fail-closed) BEFORE any
// body parsing, then parse with its own 256kb cap — same reason as staff
// auth above; unauthenticated callers must not force big JSON parse work.
app.use('/api/mcp', ...require('./routes/mcp').mcpPreParsers);
// Owner MCP admin reads (routes/mcp-admin.js): gate + key check
// BEFORE any body parsing, then a 64kb capped parse.
app.use('/api/mcp-admin', ...require('./routes/mcp-admin').mcpAdminPreParsers);

// Commands from the glasses: pass + limit for one pass BEFORE any body parsing, then a 16kb capped parse.
app.use('/api/glasses', ...require('./routes/glasses-commands').glassesPreParsers);

// Public MCP endpoint (anonymous agents): gate + rate limit BEFORE any body
// parsing, then a 64kb capped parse — dark (404) until GATE_MCP_PUBLIC flips.
app.use('/api/public/mcp', ...require('./routes/public-mcp').publicMcpPreParsers);
// Public A2A endpoint: same guard shape — dark (404) until GATE_A2A_PUBLIC.
app.use('/api/public/a2a', ...require('./routes/public-a2a').publicA2aPreParsers);

// Base64 media payloads (service/job photos, call-recording snippets, the
// photo lead magnets' customer uploads) only travel on the staff surfaces,
// the two public photo-analyze funnels and the Chrome extension's identify
// route — mount the big parser there ONLY.
// Everything else gets a tight default: the old global 50 MB ceiling let any
// anonymous endpoint force 50 MB of JSON parsing work per request.
// (/api/admin/auth keeps its stricter cap — mounted above, first parser wins.)
const LARGE_BODY_LIMIT = '50mb';
// The public photo funnels get the big parser ONLY on their /analyze
// route — the base64 uploads travel there alone, and a prefix-wide mount
// handed the anonymous /:id/claim and read endpoints 50 MB of JSON parse
// work per bogus request too (Codex #2853 r2).
// The staff surfaces require a valid staff token BEFORE the 50 MB parser runs
// — otherwise an anonymous or forged-token caller can force 50 MB of JSON
// parsing per request. Only LARGE bodies are challenged (see the middleware),
// so small unauthenticated requests pass untouched and the public photo-analyze
// funnels stay intentionally anonymous.
const { requireStaffTokenForLargeBody } = require('./middleware/large-body-auth');
for (const staffPrefix of ['/api/admin', '/api/tech']) {
  app.use(staffPrefix, requireStaffTokenForLargeBody, express.json({ limit: LARGE_BODY_LIMIT }));
}
for (const publicAnalyzePrefix of [
  '/api/public/lawn-assessment/analyze',
  '/api/public/pest-identifier/analyze',
  '/api/public/bug-id-extension/identify',
]) {
  app.use(publicAnalyzePrefix, express.json({ limit: LARGE_BODY_LIMIT }));
}
// Customer service requests carry up to 3 base64 photos (validate caps each at
// 8 MB of encoded chars — see utils/request-photo-validation.js), so a valid
// authenticated body can approach ~25 MB. Give the route its own bounded
// parser so those uploads don't 413 under the 1 MB default, without widening
// the ceiling for everything else. Authenticated + per-customer throttled.
app.use('/api/requests', express.json({ limit: '30mb' }));
// Customer Photo ID (dark, GATE_CUSTOMER_PHOTO_ID) carries up to 3 base64
// photos through the same request-photo-validation caps as /api/requests —
// same rationale, same limit. Authenticated + per-customer throttled.
//
// UNLIKE /api/requests above, this surface has a dark-gate contract (every
// handler 404s while the gate is off) and the router's own `authenticate`
// doesn't run until AFTER a body parser has already parsed up to 30 MB
// (codex GH r1 P1) — an anonymous caller could force that parse even while
// dark, and a malformed/oversized anonymous request would surface the
// parser's own 400/413 instead of the promised 404. Gate-check, THEN a
// signature-only customer-token guard (mirrors requireStaffTokenForLargeBody
// for /api/admin /api/tech above; the route's own `authenticate` still does
// the full DB-backed check), THEN the large parser.
function requireCustomerPhotoIdGateOpen(req, res, next) {
  if (!require('./config/feature-gates').isEnabled('customerPhotoId')) return res.status(404).json({ error: 'Not found' });
  return next();
}
app.use('/api/photo-id', require('./middleware/large-body-auth').requireCustomerTokenForLargeBody);
app.use('/api/photo-id', express.json({ limit: '30mb' }));
// Per-link Open Graph preview images (/og/report/:token.jpg, /og/<kind>.jpg)
// — the endpoint iMessage/SMS/email link-preview crawlers fetch, outside any
// auth. Mounted BEFORE the global body parsers below: it reads no body, and
// a junk body must never be parsed (or rejected) ahead of its privacy
// headers and limiter. See server/routes/og-preview.js.
app.use('/og', require('./routes/og-preview'));

// Worker-route HMAC signing (link-worker-auth) hashes the RAW request bytes;
// the verify hook stores them for /api/integrations/*-worker paths only.
app.use(express.json({ limit: '1mb', verify: require('./middleware/link-worker-auth').rawBodyVerify }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Public assets used by server-rendered customer pages. In production Vite
// copies these into client/dist; in local API-only dev they still need to be
// served from client/public so SSR pages can render shared brand artwork.
app.use(express.static(path.join(__dirname, '..', 'client', 'public'), {
  index: false,
  maxAge: config.nodeEnv === 'production' ? '1h' : 0,
}));

// Request logging
registerRedactedTokens(morgan);
app.use(morgan(REDACTED_COMBINED_LOG, {
  stream: { write: (message) => logger.info(message.trim()) },
}));

// =========================================================================
// API ROUTES
// =========================================================================

app.use('/api/auth', authRoutes);
app.use('/api/home-open', require('./routes/home-open'));
app.use('/api/services', serviceRoutes);
app.use('/api/service/records', require('./routes/service-records'));
app.use('/api/schedule', scheduleRoutes);
app.use('/api/billing', billingRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/requests', requestRoutes);
app.use('/api/photo-id', require('./routes/photo-id'));
app.use('/api/bouncie', bouncieRoutes);
app.use('/api/lawn-health', lawnHealthRoutes);
app.use('/api/feed', feedRoutes);
app.use('/api/satisfaction', satisfactionRoutes);
// Misting system card on Home — dark behind GATE_MOSQUITO_MISTING (request-time read).
app.use('/api/misting-system', mistingSystemRoutes);
// Yard Wrapped year-in-review card on Home — dark behind GATE_YARD_WRAPPED (request-time read).
app.use('/api/yard-wrapped', yardWrappedRoutes);
app.use('/api/property', propertyRoutes);
// Unified Property Score — dark behind GATE_PROPERTY_SCORE (request-time read).
app.use('/api/property-score', require('./routes/property-score'));
// Portal home recommendations — dark behind GATE_PROPERTY_RECOMMENDATIONS
// (request-time read).
app.use('/api/property-recommendations', require('./routes/property-recommendations'));
// Property alerts — dark behind GATE_PROPERTY_ALERTS (request-time read).
app.use('/api/property-alerts', require('./routes/property-alerts'));
// One-tap purchase — dark behind GATE_ONE_TAP_PURCHASE (request-time read).
app.use('/api/one-tap', require('./routes/one-tap-purchase'));
// One-touch pest frequency change — dark behind GATE_PEST_FREQUENCY_CHANGE (request-time read).
app.use('/api/pest-frequency', require('./routes/pest-frequency'));
app.use('/api/customer-pricing', customerPricingAiRoutes);
app.use('/api/service-preferences', require('./routes/service-preferences'));
app.use('/api/referrals', referralRoutes);
app.use('/r', require('./routes/referral-links'));
app.use('/l', require('./routes/public-shortlinks'));
// Printed-card review QR: 302 to the nearest office's Google review form (no page).
app.use('/rv', require('./routes/review-geo-link'));
// Outside-link click redirect for prep guides — registered destinations only.
app.use('/go', require('./routes/outbound-redirect'));
// Digital business card — public token-scoped data + Save-contact vCard.
app.use('/api/card', require('./routes/card-public'));
// One new home's page (QR code on a postcard): the address and its stored price by 32-hex token. Dark behind GATE_MAIL_HOME_PAGE.
// Universal-link association files (apple-app-site-association / assetlinks.json).
app.use('/.well-known', require('./routes/well-known'));
app.use('/api/promotions', promotionRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/program-guides', require('./routes/program-guides'));
app.use('/api/client-errors', require('./routes/client-errors'));
app.use('/api/push', require('./routes/push'));
// A phone says that an alert showed up (GATE_APP_BACKUP_TEXTS, dark) — by the alert's own signed token.
app.use('/api/alert-arrivals', require('./routes/alert-arrivals-public'));
// Customer activity beacons — authenticated, writes analytics rows only.
app.use('/api/customer/activity', require('./routes/customer-activity'));
// Store rating pop-up claim for the customer app (GATE_APP_RATING_PROMPT, dark) — authenticated.
app.use('/api/customer/app-rating', require('./routes/customer-app-rating'));
// Customer edits own name and email (GATE_CUSTOMER_PROFILE_EDIT, dark) — authenticated holder only.
app.use('/api/customer/profile', require('./routes/customer-profile'));
app.use('/api/tracking', trackingRoutes);
const { adminTimingMiddleware, installKnexTiming } = require('./middleware/admin-timing');
installKnexTiming(require('./models/db'));
app.use('/api/admin', adminTimingMiddleware);
app.use('/api/admin/auth', adminAuthRoutes);
app.use('/api/admin/push', adminPushRoutes);
app.use('/api/admin/visits', adminVisitsRoutes);
app.use('/api/admin/visit-closeouts', require('./routes/admin-visit-closeouts'));
app.use('/api/admin/visit-customer-info', require('./routes/admin-visit-customer-info'));
app.use('/api/admin/contact-requests', require('./routes/admin-contact-requests'));
app.use('/api/admin/intelligence-bar', adminIntelligenceBarRoutes);
app.use('/api/admin/agent-estimate', adminAgentEstimateRoutes);
app.use('/api/admin/tool-health', toolHealthRoutes);
// Mounted before adminCustomerRoutes so the customer router doesn't
// shadow the turf-profile sub-routes. Both routers share the
// /api/admin/customers prefix; Express tries them in mount order.
app.use('/api/admin/schedule/:serviceId/property-areas', require('./routes/admin-property-service-areas').serviceRouter);
app.use('/api/admin/customers/:customerId/properties/:propertyId/areas', require('./routes/admin-property-service-areas').propertyRouter);
app.use('/api/admin/customers', require('./routes/admin-customer-turf-profile'));
// Moving link routes: per-route requireAdmin, so technician paths on the shared prefix fall through.
app.use('/api/admin/customers', require('./routes/admin-customer-moves'));
app.use('/api/admin/customers/:customerId/consumer-notices', require('./routes/admin-consumer-notices'));
app.use('/api/admin/customers/:customerId/documents', require('./routes/admin-customer-documents'));
app.use('/api/admin/customers', adminCustomerRoutes);
app.use('/api/admin/customer-duplicates', require('./routes/admin-customer-duplicates'));
app.use('/api/admin/home-people', require('./routes/admin-home-people'));
app.use('/api/admin/neighborhood-access', require('./routes/admin-neighborhood-access'));
app.use('/api/admin/community-gates', require('./routes/admin-community-gates'));
app.use('/api/admin/payroll', require('./routes/admin-payroll'));
app.use('/api/admin/tech-protocol-audits', require('./routes/admin-tech-protocol-audit'));
app.use('/api/admin/tech-rewards-scoreboard', require('./routes/admin-tech-rewards-scoreboard'));
app.use('/api/admin/tech-truck-photo-checks', require('./routes/admin-tech-truck-photo-check'));
app.use('/api/admin/field-ai', require('./routes/admin-field-ai'));
app.use('/api/admin/access-codes', require('./routes/admin-access-codes'));
app.use('/api/admin/customer-geocodes', require('./routes/admin-customer-geocodes'));
app.use('/api/admin/dashboard', adminDashboardRoutes);
app.use('/api/admin/kpi-targets', require('./routes/admin-kpi-targets'));
app.use('/api/admin/usage', require('./routes/admin-usage'));
app.use('/api/admin/command-center', require('./routes/admin-command-center'));
app.use('/api/admin/feature-flags', require('./routes/admin-feature-flags'));
app.use('/api/admin/turf-height', require('./routes/admin-turf-height'));
app.use('/api/admin/estimates', adminEstimateRoutes);
app.use('/api/admin/service-outlines', adminServiceOutlineRoutes);
app.use('/api/admin/estimates', require('./routes/admin-estimate-slots'));
app.use('/api/admin/estimates', require('./routes/admin-estimate-misting-layout'));
app.use('/api/admin/estimates', require('./routes/admin-estimate-walkthrough'));
app.use('/api/admin/roof-entry-read', require('./routes/admin-roof-entry-read'));
app.use('/api/admin/exclusion-imagery', require('./routes/admin-exclusion-imagery'));
app.use('/api/admin/misting-records', require('./routes/admin-misting-records'));
app.use('/api/admin/pipeline', require('./routes/admin-pipeline'));
app.use('/api/admin/lookup', adminPropertyLookupRoutes);
app.use('/api/estimates', estimatePublicRoutes);
app.use('/api/service-outlines', serviceOutlinePublicRoutes);
// Public acquisition pages now live on wavespestcontrol.com. Redirect them
// before the SPA loads, preserving campaign parameters; URL fragments (the
// voicemail prefill credential) remain browser-only and carry across the HTTP
// redirect automatically. Unknown /estimate/:token values are private customer
// estimates and must continue through the tokenized estimate renderer.
app.get(['/estimate', '/estimate/', '/quote', '/quote/'], (req, res) => {
  const target = estimateMarketingRedirectTarget(req.path);
  return res.redirect(301, preserveOriginalQuery(target, req.originalUrl));
});
app.get('/estimate/:token', (req, res, next) => {
  const target = estimateMarketingRedirectTarget(`/estimate/${req.params.token}`);
  if (target) return res.redirect(301, preserveOriginalQuery(target, req.originalUrl));
  return estimatePublicRoutes.openReplacementEstimate(req, res, () => estimatePublicRoutes.handleEstimateView(req, res, next));
});
app.use('/api/public/quote', paidEstimatorDailyLimiter, publicQuoteRoutes);
app.use('/api/public/estimator', paidEstimatorDailyLimiter, publicPropertyLookupRoutes);
app.use('/api/admin/reviews', adminReviewRoutes);
app.use('/api/admin/settings', adminSettingsRoutes);
app.use('/api/admin/backlink-agent', adminBacklinkAgentRoutes);
app.use('/api/admin/import', adminImportRoutes);
app.use('/api/admin/estimator', propertyLookupV2Routes);
app.use('/api/admin/referrals', adminReferralRoutes);
app.use('/api/reviews', reviewsPublicRoutes);
app.use('/api/admin/dispatch', adminDispatchRoutes);
app.use('/api/admin/auto-dispatch', require('./routes/admin-auto-dispatch'));
app.use('/api/admin/tech-out', require('./routes/admin-tech-out'));
app.use('/api', require('./routes/visual-service-moments'));
app.use('/api/admin/dev', require('./routes/admin-dev-tech-status'));
app.use('/api/admin/dev', require('./routes/admin-dev-job-status'));
app.use('/api/admin/dev', require('./routes/admin-dev-dispatch-alert'));
app.use('/api/stripe/terminal', require('./routes/stripe-terminal'));
app.use('/api/admin/communications', adminCommsRoutes);
app.use('/api/admin/communications', adminCommsAttachRoutes);
app.use('/api/admin/email-templates', require('./routes/admin-email-templates'));
app.use('/api/admin/notification-events', require('./routes/admin-notification-events'));
app.use('/api/admin/newsletter', require('./routes/admin-newsletter'));
app.use('/api/public/newsletter', require('./routes/public-newsletter'));
app.use('/api/public/email-resubscribe', require('./routes/public-email-resubscribe'));
app.use('/api/public/lead-drip', require('./routes/public-lead-drip'));
app.use('/api/public/ui-flags', require('./routes/public-ui-flags'));
app.use('/api/public/social-feed', require('./routes/social-feed-public'));
app.use('/api/public/automation-preview', require('./routes/public-automation-preview'));
app.use('/api/public/service-areas', require('./routes/public-service-areas'));
app.use('/api/public/pricing-ranges', require('./routes/public-pricing-ranges'));
// Catalog-derived product menu for the website quote form (C2) — public,
// read-only, no engine keys on the wire.
app.use('/api/public/services', require('./routes/public-services-menu'));
// Public MCP read-only tool surface for AI agents — gated (404 when off),
// rate-limited, read-only registry; see routes/public-mcp.js.
app.use('/api/public/mcp', require('./routes/public-mcp'));
// Public A2A informational endpoint — gated (404 when off), static reply.
app.use('/api/public/a2a', require('./routes/public-a2a'));
app.use('/api/public/credentials', require('./routes/public-credentials'));
app.use('/api/public/track', require('./routes/track-public'));
// Client-side GrowthBook exposure intake (experimentation Phase 2) — gated by
// GATE_GROWTHBOOK inside the route (404 when off), own per-route rate limit.
app.use('/api/public/experiments', require('./routes/experiments-public'));
app.use('/api/public/reschedule', require('./routes/reschedule-public'));
// Customer self-serve re-service scheduler (standing customer link).
// Token-gated on customers.reservice_token; every route 404s until
// GATE_RESERVICE_SELF_SERVE is on.
app.use('/api/public/reservice', require('./routes/reservice-public'));
// Lead-scoped consultation-booking link ("Book with Adam" — the free Waves
// Assessment). Token-gated on the signed lead-consultation token; every
// route 404s until GATE_LEAD_INSPECTION_LINK is on.
app.use('/api/public/inspection', require('./routes/inspection-public'));
// "Book a free Waves Assessment first" from an estimate: the estimate's own token, the same page contract as
// /inspection.
app.use('/api/public/estimate-assessment', require('./routes/estimate-assessment-public'));
// Customer appointment page (24h reminder + booking confirmation link
// target). Token-gated on the same reschedule_token; every route 404s
// until GATE_APPOINTMENT_PAGE is on.
app.use('/api/public/appointment', require('./routes/appointment-public'));
// "Secure your appointment" card-on-file capture page (appointment-card-
// request funnel). Token-gated; unreachable until the funnel sends links.
app.use('/api/public/secure-card', require('./routes/secure-card-public'));
app.use('/api/public/prep', require('./routes/prep-public'));
app.use('/api/public/price-change', require('./routes/price-change-public'));
// Customer moving page: the link the office sends a customer who is moving. Token-gated on
// customer_moves.token.
app.use('/api/public/moving', require('./routes/moving-public'));
app.use('/api/public/lawn-diagnostic', require('./routes/public-lawn-diagnostic'));
app.use('/api/public/lawn-assessment', photoAssessmentDailyLimiter, require('./routes/public-lawn-assessment'));
app.use('/api/public/pest-identifier', photoAssessmentDailyLimiter, require('./routes/public-pest-identifier'));
app.use('/api/public/bug-id-extension', require('./routes/public-bug-id-extension'));
app.use('/api/public/careers/offer', require('./routes/public-careers-offer'));
app.use('/api/public/careers', require('./routes/public-careers'));
app.use('/api/public/estimates', require('./routes/estimate-ask-voice-public'));
app.use('/api/public/estimates', require('./routes/estimate-slots-public'));
app.use('/api/public/products', require('./routes/public-products'));
app.use('/api/public/pest-forecast', require('./routes/public-pest-forecast'));
app.use('/api/public/yard-calendar', require('./routes/public-yard-calendar'));
app.use('/api/public/watering-plan', require('./routes/public-watering-plan'));
app.use('/api/public/pest-pressure-index', require('./routes/public-pest-pressure-index'));
app.use('/api/public/ai-intake', askWavesDailyLimiter, require('./routes/public-ai-intake'));
app.use('/api/admin/credentials', require('./routes/admin-credentials'));
app.use('/api/admin/seo-diagnosis', require('./routes/admin-seo-diagnosis'));
// Twilio webhook signature validation. Runs before BOTH Twilio routers
// so /sms /status (twilio-webhook.js) and /voice /call-complete /recording-status
// /transcription /call-status /outbound-* (twilio-voice-webhook.js) all
// authenticate inbound requests against X-Twilio-Signature.
//
// Defaults to TWILIO_SIGNATURE_VALIDATION=enforce so public Twilio callbacks
// fail closed unless an operator explicitly opts into log/disabled mode.
//
// See server/middleware/twilio-signature.js + docs/call-triage-discovery.md §14.
const { validateTwilioSignature } = require('./middleware/twilio-signature');

// twilio-webhook.js handles /sms + /status; twilio-voice-webhook.js handles /voice, /call-complete,
// /recording-status, /transcription, /outbound-admin-prompt — no path conflicts under same mount.
app.use('/api/webhooks/twilio', validateTwilioSignature, twilioWebhookRoutes);
app.use('/api/webhooks/lead', leadIntakeLimiter, require('./routes/lead-webhook'));
app.use('/api/leads', leadIntakeLimiter, require('./routes/lead-webhook'));
// Bilingual AI voice agent posts captured leads here (fail-closed shared-secret
// auth inside the route). JSON body — mounted after express.json above.
app.use('/api/webhooks/voice-agent', require('./routes/webhooks-voice-agent'));
app.use('/api/reports', reportsPublicRoutes);
app.use('/api/visit-summary', require('./routes/visit-summary-public'));
app.use('/api/admin/inventory', adminInventoryRoutes);
app.use('/api/admin/price-match', adminPriceMatchRoutes);
app.use('/api/admin/rebates', adminRebatesRoutes);
app.use('/api/admin/price-change', require('./routes/admin-price-change'));
app.use('/api/admin/workflows', adminWorkflowRoutes);
app.use('/api/admin/ads', adminAdsRoutes);
app.use('/api/admin/seo/actions', require('./routes/admin-seo-actions'));
app.use('/api/admin/seo/url-intelligence', require('./routes/admin-seo-url-intelligence'));
app.use('/api/admin/seo', adminSeoRoutes);
app.use('/api/admin/content-registry', require('./routes/admin-content-registry'));
app.use('/api/admin/content', adminContentRoutes);
app.use('/api/admin/knowledge', adminKnowledgeRoutes);
app.use('/api/admin/csr', adminCsrRoutes);
app.use('/api/tech/knowledge', techKnowledgeRoutes);
app.use('/api/dispatch', require('./middleware/admin-auth').adminAuthenticate, require('./middleware/admin-auth').requireTechOrAdmin, dispatchRoutes);
app.use('/api/knowledge', require('./middleware/admin-auth').adminAuthenticate, require('./middleware/admin-auth').requireTechOrAdmin, dispatchKnowledgeRoutes);
app.use('/api/booking', require('./routes/booking'));
app.use('/api/ai', aiAssistantRoutes);
app.use('/api/webhooks/twilio', validateTwilioSignature, twilioVoiceWebhookRoutes);
// Collections outbound-voice vestibule + relay action (PR B) — same mount +
// signature validation; every route fails closed (bare hangup) unless
// GATE_VOICE_LATE_PAYMENT is exactly 'true'.
app.use('/api/webhooks/twilio', validateTwilioSignature, require('./routes/collections-voice-webhook'));
app.use('/api/admin/protocols', require('./routes/admin-protocols'));
app.use('/api/admin/product-mix-rules', require('./routes/admin-product-mix-rules'));
app.use('/api/admin/revenue', require('./routes/admin-revenue'));
app.use('/api/admin/cost-cards', require('./routes/admin-cost-cards'));
app.use('/api/admin/schedule/find-time', require('./routes/admin-schedule-find-time'));
app.use('/api/admin/schedule/new-caller', require('./routes/admin-schedule-new-caller'));
app.use('/api/admin/schedule/reminders', require('./routes/admin-calendar-reminders'));
app.use('/api/admin/schedule/blocks', require('./routes/admin-schedule-blocks'));
app.use('/api/admin/schedule/:visitId/visit-notes', require('./routes/admin-visit-notes'));
app.use('/api/admin/schedule/:visitId/prepaid-year', require('./routes/admin-prepaid-year'));
app.use('/api/admin/schedule/:visitId/same-day-jobs', require('./routes/admin-same-day-jobs'));
app.use('/api/admin/schedule/:visitId/corrects-visit', require('./routes/admin-corrects-visit'));
app.use('/api/admin/schedule', require('./routes/admin-schedule'));
// Standalone technicians list — used by CreateAppointmentModal and other components.
// Assignable rows only: the modal's picker feeds the save-time eligibility
// assert, so anyone listed here must be able to take the visit.
app.get('/api/admin/technicians', require('./middleware/admin-auth').adminAuthenticate, require('./middleware/admin-auth').requireTechOrAdmin, async (req, res, next) => {
  try {
    const techs = await require('./services/technician-eligibility')
      .applyAssignable(require('./models/db')('technicians'))
      .select('id', 'name', 'role', 'phone', 'active')
      .orderBy('name');
    // A technician gets its own phone and coworkers' names only (owner
    // 2026-11-04, "Own number only"); an admin response is unchanged.
    const { technicianPickerRows, defaultPickerTechnicianId } = require('./services/technician-picker-rows');
    res.json({ technicians: technicianPickerRows(techs, req), defaultTechnicianId: await defaultPickerTechnicianId(techs, req) });
  } catch (err) { next(err); }
});
app.use('/api/admin/data-hygiene', require('./routes/admin-data-hygiene'));
app.use('/api/admin/agents', require('./routes/admin-agents'));
app.use('/api/admin/agent-decisions', require('./routes/admin-agent-decisions'));
app.use('/api/admin/typed-decisions', require('./routes/admin-typed-decisions'));
app.use('/api/admin/drafts', require('./routes/admin-drafts'));
app.use('/api/admin/gbp', require('./routes/admin-gbp'));
app.use('/api/admin/automations', require('./routes/admin-automations'));
app.use('/api/admin/social-media', require('./routes/admin-social-media'));
app.use('/api/admin/social-videos', require('./routes/admin-social-videos'));
app.use('/api/admin/visit-captures', require('./routes/admin-visit-captures'));
app.use('/api/admin/call-recordings', require('./routes/admin-call-recordings'));
app.use('/api/admin/call-screen-pop', require('./routes/admin-call-screen-pop'));
app.use('/api/admin/triage', require('./routes/admin-triage'));

app.use('/api/admin/contracts', require('./routes/admin-contracts'));
app.use('/api/admin/document-templates', require('./routes/admin-document-templates'));
app.use('/api/tech/staff-documents', require('./routes/tech-staff-documents'));
// Mount BEFORE /api/admin/invoices so check-deposits routes aren't shadowed by /:id and
// admin-invoices.js's Intelligence Bar read-catalog fingerprint stays untouched.
app.use('/api/admin/invoices/check-deposits', require('./routes/admin-check-deposits'));
app.use('/api/admin/invoices', require('./routes/admin-invoices'));
app.use('/api/admin/billing-recovery', require('./routes/admin-billing-recovery'));
app.use('/api/admin/payers', require('./routes/admin-payers'));
app.use('/api/admin/job-forms', require('./routes/admin-job-forms'));
app.use('/api/admin/job-costs', require('./routes/admin-job-costs'));
app.use('/api/admin/job-expenses', require('./routes/admin-job-expenses'));
app.use('/api/admin/projects', require('./routes/admin-projects'));
// Statement pay (P3) mounts BEFORE /api/pay so its two-segment paths aren't
// shadowed by the invoice router's `/:token`. Gated behind GATE_PAYER_STATEMENTS.
app.use('/api/pay/statement', require('./routes/pay-statement'));
app.use('/api/pay', require('./routes/pay-v2'));
app.use('/api/receipt', require('./routes/receipt-v2'));
app.use('/api/contracts', require('./routes/contracts-public'));
app.use('/api/rate', require('./routes/review-gate'));
app.use('/api/admin/tax', require('./routes/admin-tax'));
app.use('/api/admin/accounting', require('./routes/admin-accounting'));
app.use('/api/admin/pricing', require('./routes/admin-pricing-strategy'));
app.use('/api/admin/lawn-assessment', require('./routes/admin-lawn-assessment'));
// Read-only preview of a not-yet-completed visit's customer report (admin only; sends/writes nothing).
app.use('/api/admin/report-preview', require('./routes/admin-report-preview'));
app.use('/api/admin/report-archive', require('./routes/admin-report-archive'));
// Photo-assessment lead magnets (lawn + pest) — admin list/detail/send surface.
app.use('/api/admin/photo-assessments', require('./routes/admin-photo-assessments'));
// Recruiting queue — job applications from the public careers funnel.
app.use('/api/admin/careers', require('./routes/admin-careers'));
app.use('/api/admin/knowledge-bridge', require('./routes/admin-knowledge-bridge'));
app.use('/api/admin/assessment-analytics', require('./routes/admin-assessment-analytics'));
app.use('/api/admin/treatment-plans', require('./routes/admin-treatment-plans'));
app.use('/api/admin/equipment', require('./routes/admin-equipment'));
app.use('/api/admin/equipment-systems', require('./routes/admin-equipment-systems'));
app.use('/api/admin/analytics', require('./routes/admin-analytics'));
app.use('/api/admin/token-health', require('./routes/admin-token-health'));
app.use('/api/admin/integrations', require('./routes/admin-integrations'));
// Outside uptime check (the MacBook Air, key hermes_watchdog) — PII-free health
// snapshot; dark behind GATE_HERMES_WATCHDOG.
app.use('/api/integrations/watchdog-worker', require('./routes/integrations-watchdog-worker'));
// MCP read-only knowledge tools — machine auth (MCP_SERVICE_TOKEN), gated.
app.use('/api/mcp', require('./routes/mcp'));
// Owner MCP admin reads — Intelligence Bar read tools under an mcp_read key, gated.
app.use('/api/mcp-admin', require('./routes/mcp-admin'));
// Commands from the glasses: the pass of one iPhone, gated.
app.use('/api/glasses', require('./routes/glasses-commands'));
// The signed-in page and the glasses pass of its iPhone, gated.
app.use('/api/admin/glasses', require('./routes/admin-glasses'));
// Settings > Access: the owner's Claude key and the areas it reaches.
app.use('/api/admin/claude-access', require('./routes/admin-claude-access'));
// External ops-cron findings → ops_digest bell rows — machine auth
// (OPS_DIGEST_INGEST_TOKEN); 404 until the token is set.
app.use('/api/ops/digest', require('./routes/ops-digest-ingest'));
// Weekly series posts from the owner's other Mac → scheduled FB/IG/GBP rows —
// machine auth (SOCIAL_SERIES_INGEST_TOKEN); 404 until the token is set.
app.use('/api/social/series', require('./routes/social-series-ingest'));
app.use('/api/admin/kb', require('./routes/admin-kb'));
app.use('/api/admin/company-facts', require('./routes/admin-company-facts'));
app.use('/api/admin/notifications', require('./routes/admin-notifications'));
app.use('/api/admin/needs-me', require('./routes/admin-needs-me'));
app.use('/api/customer-notifications', require('./routes/customer-notifications'));
// GATE_PORTAL_MESSAGES: the customer's Messages page (their portal thread with the office); 404 while dark.
app.use('/api/portal-messages', require('./routes/portal-messages'));
app.use('/api/billing/autopay', require('./routes/customer-autopay'));
app.use('/api/admin/payments', require('./routes/admin-payments-reconcile'));
app.use('/api/review', reviewPublicRoutes);
app.use('/api/admin/review-requests', adminReviewRequestRoutes);
app.use('/api/admin/requests', require('./routes/admin-requests'));
app.use('/api/admin/portal-inbox', require('./routes/admin-portal-inbox'));
app.use('/api/admin/voicemail', require('./routes/admin-voicemail'));
app.use('/api/admin/staff-chat', require('./routes/admin-staff-chat'));
app.use('/api/admin/wiki', require('./routes/admin-wiki'));
app.use('/api/admin/health', require('./routes/admin-health'));
app.use('/api/admin/timetracking', require('./routes/admin-timetracking'));
app.use('/api/admin/timesheets', require('./routes/admin-timesheet-approval'));
app.use('/api/tech/timetracking', require('./routes/tech-timetracking'));
app.use('/api/tech/payroll', require('./routes/tech-payroll'));
app.use('/api/tech/rewards-scoreboard', require('./routes/tech-rewards-scoreboard'));
app.use('/api/tech/truck-photo-check', require('./routes/tech-truck-photo-check'));
app.use('/api/admin/leads', require('./routes/admin-leads'));
app.use('/api/admin/consultations', require('./routes/admin-consultations'));
app.use('/api/admin/equipment-maintenance', require('./routes/admin-equipment-maintenance'));
app.use('/api/admin/mileage', require('./routes/admin-mileage'));
app.use('/api/admin/compliance-v2', require('./routes/admin-compliance-v2'));
app.use('/api/admin/services', require('./routes/admin-services'));
app.use('/api/admin/discounts', require('./routes/admin-discounts'));
app.use('/api/admin/banking', require('./routes/admin-banking'));
app.use('/api/admin/dashboard-ops', require('./routes/admin-dashboard-ops'));
app.use('/api/admin/sms-templates', require('./routes/admin-sms-templates'));
app.use('/api/admin/email', require('./routes/admin-email'));
// Bid Desk: staff-only list, detail and decisions for bid invites.
app.use('/api/admin/bid-desk', require('./routes/admin-bid-desk'));
app.use('/api/admin/bid-contracts', require('./routes/admin-bid-contracts'));
// Bid kit (admin only).
app.use('/api/admin/bid-kit', require('./routes/admin-bid-kit'));
// Prospects: the Builders permit list (admin only, read only).
app.use('/api/admin/prospects', require('./routes/admin-prospects'));
// Trip link summary (staff only, read only).
app.use('/api/admin/trip-link', require('./routes/admin-trip-link'));
app.use('/api/admin/pricing-config', require('./routes/admin-pricing-config'));
app.use('/api/admin/pricing-proposals', require('./routes/admin-pricing-proposals'));
app.use('/api/admin/pricing-reality-check', require('./routes/admin-pricing-reality-check'));
app.use('/api/admin/rate-review', require('./routes/admin-rate-review'));
app.use('/api/tech/field-lead', require('./routes/tech-field-lead'));
// Technician estimate tool (GATE_TECH_ESTIMATES, dark): every path answers 404 {enabled:false} while the gate or the technician's switch is off.
app.use('/api/tech/estimates', require('./routes/tech-estimates'));
// Scoped walk-up Quote QR -> full estimator flow (GATE_WALKUP_TECH_ESTIMATE, dark by default).
app.use('/api/tech/walkup-estimates', require('./routes/tech-walkup-estimates'));
// Review link by text to a known customer (GATE_STAFF_REVIEW_TEXT, dark): every path answers 404 while the gate is off.
app.use('/api/tech/review-text', require('./routes/tech-review-text'));
// The review code a finished visit shows by itself. Makes a link, sends nothing.
app.use('/api/tech/visit-review-code', require('./routes/tech-visit-review-code'));
// Quote link by text to a number its owner typed (GATE_WALKUP_LINK_TEXT, dark): the send answers 404 while the gate is off.
app.use('/api/tech/walkup-link-text', require('./routes/tech-walkup-link-text'));
app.use('/api/tech/lawn-diagnostic', require('./routes/tech-lawn-diagnostic'));
app.use('/api/tech/pest-id', require('./routes/tech-pest-id'));
app.use('/api/notification-prefs', require('./routes/notification-prefs'));
app.use('/api/bouncie', require('./routes/bouncie-webhook'));
app.use('/api/webhooks/bouncie', require('./routes/webhooks-bouncie'));
app.use('/api/tech/notifications', require('./routes/tech-notifications'));
app.use('/api/tech/line', require('./routes/tech-line'));
app.use('/api/tech/answers', require('./routes/tech-answers'));
app.use('/api/tech/snap-id', require('./routes/tech-snap-id'));
app.use('/api/tech/mix-plan', require('./routes/tech-mix-plan'));
app.use('/api/tech/services', require('./routes/tech-track'));
app.use('/api/tech/dictation', require('./routes/tech-dictation'));
app.use('/api/tech/truck-check', require('./routes/tech-truck-check'));
app.use('/api/tech/truck-day', require('./routes/tech-truck-day'));
app.use('/api/tech/follow-ups', require('./routes/tech-follow-ups'));
app.use('/api/tech/sos', require('./routes/tech-sos'));
app.use('/api/tech/office-chat', require('./routes/tech-office-chat'));
app.use('/api/tech/spot-mix', require('./routes/tech-spot-mix'));
const adminVehiclesRouter = require('./routes/admin-vehicles');
app.use('/api/admin/vehicles', adminVehiclesRouter);
app.use('/api/admin/mic-test', require('./routes/admin-mic-test'));
app.use('/api/admin', require('./routes/admin-billing-health'));

// Health check. Public and unauthenticated (Railway probes it), so it must
// not enumerate internal state: the full feature-gate map told anyone which
// dark lanes exist and which kill switches are live. Staff surfaces read
// gates through their authenticated APIs, not from here.
app.get('/api/health', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  // Readiness ping: a hung or broken database must not report healthy (an
  // uncaughtException is swallowed at startup by design, so /api/health was the
  // only place an instance with a dead DB still looked fine). Kept fast and
  // cancel-on-timeout so a slow DB can't stall Railway's probe.
  const healthy = await require('./utils/db-health').isDatabaseReady(require('./models/db'));
  const database = healthy ? 'ok' : 'unavailable';
  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    service: 'waves-customer-portal',
    timestamp: new Date().toISOString(),
    environment: config.nodeEnv,
    database,
    staffMaintenance: { enabled: isStaffMaintenanceEnabled() },
  });
});

// =========================================================================
// SERVE FRONTEND (Production)
// =========================================================================

if (config.nodeEnv === 'production') {
  const clientBuild = path.join(__dirname, '..', 'client', 'dist');
  const fs = require('fs');
  const {
    applyHtmlMetadata,
  } = require('./services/report-page-metadata');
  const { loadLinkPreviewMetadata, redactLinkPreviewPath } = require('./services/link-preview-metadata');
  const { portalUrl } = require('./utils/portal-url');

  // Per-section PWA shape. /admin and /tech each install as their own
  // home-screen icon with their own name/manifest/start_url, instead of
  // every install path inheriting the customer-portal label. iOS reads
  // <link rel="manifest"> + <title> + apple-mobile-web-app-title at
  // install time, so swapping all three based on URL prefix is enough.
  //
  // Add new sections here if a future surface needs its own PWA.
  const SECTIONS = [
    {
      prefix: '/admin',
      manifest: '/admin-manifest.json',
      title: 'Waves',
      appleTitle: 'Waves',
      themeColor: '#18181B',
      // html.admin-app scopes the admin form/font CSS (index.css) and marks
      // the document as already-admin for the SPA's bookmark-meta snapshot.
      // Served here so a cold /admin load has it on first paint; Vite dev
      // serves the raw index.html, where AdminSafariShell's effect adds it
      // after mount instead (dev is not a home-screen install surface).
      htmlClass: 'admin-app',
    },
    {
      prefix: '/tech',
      manifest: '/tech-manifest.json',
      title: 'Waves Admin',
      appleTitle: 'Waves Admin',
      themeColor: '#18181B',
    },
  ];
  function pickSection(reqPath) {
    return SECTIONS.find((s) => reqPath === s.prefix || reqPath.startsWith(s.prefix + '/')) || null;
  }
  async function renderHTML(reqPath) {
    // Read fresh each call — index.html is small (~3KB) and the
    // surrounding handlers are already no-cache, so fresh reads keep
    // deploys snappy without a stale-cache footgun.
    let html = fs.readFileSync(path.join(clientBuild, 'index.html'), 'utf8');
    // Every page gets a branded, absolute default og:image FIRST — before
    // the section/link-preview overrides below, which is what lets a more
    // specific override (title/description included) win for a page that
    // has one, while an ordinary page keeps this default image with the
    // static title/description index.html already carries (applyHtmlMetadata
    // falls back to those same defaults when a field isn't given).
    html = applyHtmlMetadata(html, {
      previewTitle: 'Waves',
      image: {
        url: portalUrl('/og/default.jpg'),
        width: 1200,
        height: 630,
        alt: 'Waves Pest Control',
      },
    });
    const section = pickSection(reqPath);
    if (section) {
      html = html.replace(/href="\/manifest\.json"/, `href="${section.manifest}"`);
      html = applyHtmlMetadata(html, {
        title: section.title,
        appleTitle: section.appleTitle,
        themeColor: section.themeColor,
        htmlClass: section.htmlClass,
      });
    }
    try {
      const linkPreviewMetadata = await loadLinkPreviewMetadata(reqPath);
      if (linkPreviewMetadata) html = applyHtmlMetadata(html, linkPreviewMetadata);
    } catch (err) {
      logger.warn(`[link-preview] Failed to render link-preview metadata for ${redactLinkPreviewPath(reqPath)}: ${err.code || err.name}`);
    }
    return html;
  }

  async function sendSpaHtml(req, res, next) {
    try {
      res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.set('Content-Type', 'text/html; charset=utf-8');
      applySensitiveSpaHeaders(req.path, res);
      return res.send(await renderHTML(req.path));
    } catch (err) {
      return next(err);
    }
  }

  function isMissingStaticAssetRequest(reqPath) {
    const lastSegment = path.basename(reqPath || '');
    return /\.[A-Za-z0-9]{1,12}$/.test(lastSegment);
  }

  // Never cache sw.js or index.html — ensures deploys are picked up immediately
  app.get('/sw.js', (req, res) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Service-Worker-Allowed', '/');
    res.sendFile(path.join(clientBuild, 'sw.js'));
  });
  app.get('/', (req, res, next) => {
    if (req.accepts('html')) {
      return sendSpaHtml(req, res, next);
    }
    next();
  });
  app.get(/^\/report\/[a-f0-9]{32}\/?$/i, reportsPublicRoutes.reportLimiter, sendSpaHtml);
  app.get(/^\/recap\/[a-f0-9]{32}\/?$/i, reportsPublicRoutes.reportLimiter, sendSpaHtml);
  app.get(/^\/visit\/[a-f0-9]{64}\/?$/, require('./middleware/no-store').noStore, reportsPublicRoutes.reportLimiter, sendSpaHtml);

  app.use(precompressedAssets(clientBuild));
  app.use(express.static(clientBuild, {
    maxAge: '1y',       // Cache hashed assets (/assets/*) for 1 year
    immutable: true,
    setHeaders: (res, filePath) => {
      // But never cache index.html, sw.js, or the per-build asset list —
      // all three keep a stable filename across deploys, so the immutable
      // year above would pin the previous build's copy.
      if (filePath.endsWith('.html') || filePath.endsWith('sw.js') || filePath.endsWith('build-assets.json')) {
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
    },
  }));

  // SPA fallback — serve index.html for all non-API routes, with the
  // per-section title/manifest swap so /admin and /tech install as
  // their own PWAs.
  app.get('*', (req, res, next) => {
    if (!req.path.startsWith('/api')) {
      if (isMissingStaticAssetRequest(req.path)) return next();
      return sendSpaHtml(req, res, next);
    }
    return next();
  });
}

// =========================================================================
// ERROR HANDLING
// =========================================================================

// Sentry debug/test route — dev-only. In production this was a public,
// unauthenticated error generator (Sentry-quota noise on demand).
if (config.nodeEnv !== 'production') {
  app.get("/debug-sentry", function mainHandler(req, res) {
    throw new Error("My first Sentry error!");
  });
}

// A client that hung up mid-upload is not a server fault: it stops here, before Sentry sees it
// (middleware/errors.js uploadHangUp; multer 2 reports these, multer 1 was silent).
app.use(uploadHangUp);

// Sentry error handler — must be before other error middleware
Sentry.setupExpressErrorHandler(app, { shouldHandleError: shouldCaptureSentryError });

app.use(notFound);
app.use(errorHandler);

// =========================================================================
// START SERVER
// =========================================================================

const PORT = config.port;

// Wrap Express in an http.Server so Socket.io can attach to the same
// listener. Express's app.listen() returns an http.Server too, but
// constructing it explicitly makes the io attach point obvious and
// gives us a handle for graceful shutdown.
const http = require('http');
const httpServer = http.createServer(app);
if (process.env.WAVES_LOCAL_DEV === '1') {
  httpServer.on('error', (error) => {
    console.error(`[local-dev] API listener failed: ${error.code}`);
    process.exit(1);
  });
}

const { attachSockets } = require('./sockets');
const io = attachSockets(httpServer);

// Voice-AI relay (Twilio ConversationRelay → Claude), Phase 0. Fail-closed:
// a no-op unless VOICE_RELAY_ENABLED=true, in which case it registers a
// path-scoped ws upgrade handler (/ws/voice-agent) that coexists with the
// Socket.io dispatch server above without touching its upgrade path. Wrapped so
// any failure here can never block API boot.
try {
  require('./services/voice-agent/relay-server').attachVoiceRelay(httpServer);
} catch (e) {
  logger.error(`[voice-relay] attach failed (continuing without it): ${e.message}`);
}

// Migrations are NOT run from this process. They run as Railway's
// pre-deploy command (Railway service setting:
//   npm run db:migrate
// ) — once per deploy, fail-fast: if migrate:latest exits non-zero,
// Railway rejects the deploy and the previous version stays live.
// Per-boot in-process migration was the old pattern (issue #286);
// it ran every container start, raced concurrent boots, and the
// retry loop's swallow list (`already exists`, `duplicate key`,
// `current transaction is aborted`) could mask real schema drift
// without anyone noticing. If you're seeing migration failures, look
// at the Railway deploy log, not the boot log.
//
// Managed local dev verifies migrations without writing. Run
// `npm run dev:migrate` explicitly against the dedicated dev database.
// Prime the catalog-name cache BEFORE accepting traffic so the first
// requests already display real service identities instead of the lossy
// regex fallback (service-catalog-names.js). Bounded: a slow/failed prime
// falls back to today's behavior rather than delaying boot.
// Keep this read-only cache in managed dev too: its canonical names are
// application behavior, unlike the mutating recovery workers below.
const primeCatalogNames = config.nodeEnv === 'test'
  ? Promise.resolve()
  : require('./services/service-catalog-names').startCatalogNameRefresh(logger);

// Compile the shared re-entry claim patterns before accepting traffic, so
// the first live voice turn or email draft doesn't pay V8's one-time regex
// compilation (about a second, synchronous; #4905). Never blocks boot.
const primeGuardrails = primeCatalogNames.then(() => {
  if (config.nodeEnv === 'test') return;
  try {
    const ms = require('./services/content/content-guardrails').warmReentrySafetyPatterns();
    logger.info(`[boot] re-entry claim patterns compiled in ${ms}ms`);
  } catch (err) {
    logger.warn(`[boot] re-entry claim pattern warm-up failed: ${err.message}`);
  }
});

// One read per release, so the website's first visitor does not wait for the social networks. Never rejects.
if (process.env.WAVES_LOCAL_DEV !== '1' && config.nodeEnv !== 'test') primeGuardrails.then(() => require('./services/social-feed').getFeed());

primeGuardrails.then(() => httpServer.listen(PORT, process.env.WAVES_LOCAL_DEV === '1' ? '127.0.0.1' : undefined, () => {
  const mem = process.memoryUsage();
  logger.info(`Waves API running on port ${PORT} | RSS: ${Math.round(mem.rss/1024/1024)}MB | Heap: ${Math.round(mem.heapUsed/1024/1024)}MB`);
  logger.info(`   Environment: ${config.nodeEnv} | Client: ${config.clientUrl}`);
  // The running Node release, so the deploy log shows it without a shell in the container.
  logger.info(`[boot] node ${process.version}`);
  if (config.nodeEnv !== 'test') {
    require('./services/model-switchboard').warnUncataloguedModels(logger);
  }

  const dbUrl = process.env.DATABASE_URL || process.env.DATABASE_PRIVATE_URL || process.env.POSTGRES_URL;
  logger.info(`Database: ${dbUrl ? dbUrl.replace(/:[^:@]+@/, ':***@').substring(0, 60) + '...' : 'NOT SET'}`);

  (async () => {
    // Register production schedulers before the potentially slow pricing read.
    if (process.env.WAVES_LOCAL_DEV !== '1' && config.nodeEnv !== 'test') {
      initScheduledJobs();
      // Banking sync stays ungated so passive payout backfill keeps working
      // when GATE_CRON_JOBS is off. See scheduler.js for the rationale.
      initBankingSync();
    }

    // This read-only configuration refresh is needed in managed dev too.
    try {
      const { syncConstantsFromDB } = require('./services/pricing-engine');
      await syncConstantsFromDB();
    } catch (err) {
      logger.warn(`[pricing-engine] Initial DB sync skipped: ${err.message}`);
    }

    // The managed launcher uses isolated fixtures; recovery workers must not
    // mutate those fixtures between assertions. Production recovery is unchanged.
    if (process.env.WAVES_LOCAL_DEV === '1') return;

    // Terminal Tap to Pay: surface missing/short TERMINAL_HANDOFF_SECRET in
    // the deploy log immediately. Not a hard boot failure — the portal is
    // designed to tolerate partial config, and taking down 90 unrelated
    // routes because one feature's secret is missing would be wrong blast
    // radius. The endpoint still refuses to mint at runtime, but this log
    // line means ops sees the problem when they look at the deploy, not
    // when a tech on-site gets a 500.
    {
      const s = process.env.TERMINAL_HANDOFF_SECRET;
      if (!s || s.length < 32) {
        const msg = s
          ? '[stripe-terminal] TERMINAL_HANDOFF_SECRET is set but shorter than 32 chars — handoff minting DISABLED. Regenerate with: openssl rand -hex 32'
          : '[stripe-terminal] TERMINAL_HANDOFF_SECRET is NOT SET — handoff minting DISABLED. Generate with: openssl rand -hex 32 and set in Railway env.';
        if (config.nodeEnv === 'production') logger.error(msg); else logger.warn(msg);
      }
    }

    // Stripe payout sync runs twice daily at 8 AM and 8 PM ET via
    // initBankingSync() — registered above outside the cron-gate so the
    // catch-up still runs in prod when GATE_CRON_JOBS is off. Real-time
    // updates arrive via the payout.* webhook in stripe-webhook.js.

    // Service report PDF jobs are best-effort customer-document work. Keep
    // the worker in-process so the single Railway web dyno drains retry jobs
    // created by completion, email, or public PDF requests.
    {
      // GATE_PAY_INCLUDE_BALANCE kill-switch enforcement (codex #3427 r22
      // P1, hardened r23): booting with the gate OFF revokes any
      // outstanding unconfirmed combined pay sessions — a prepared
      // combined ACH PI is confirmable straight from the browser, so the
      // flip must not leave one able to charge every sibling. Runs
      // IMMEDIATELY at boot and retries DURABLY every 5 minutes until a
      // pass completes with zero failures (unreadable PIs, cancel errors,
      // and Stripe-unconfigured all count as failures) — never a single
      // swallowed attempt.
      const kickGateOffRevoke = () => {
        require('./services/pay-combined').revokeOutstandingCombinedSessionsOnGateOff()
          .then((summary) => {
            // Re-arm on failures AND on in-flight sessions (codex r26 P1):
            // a processing combined ACH must stay watched until it settles
            // or becomes cancelable.
            if (summary && !summary.skipped && (summary.failed > 0 || summary.pending > 0)) {
              setTimeout(kickGateOffRevoke, 5 * 60 * 1000).unref();
            }
          })
          .catch((err) => {
            logger.error(`[pay-combined] gate-off revoke sweep failed: ${err.message} — retrying in 5m`);
            setTimeout(kickGateOffRevoke, 5 * 60 * 1000).unref();
          });
      };
      kickGateOffRevoke();
    }

    {
      const runPdfQueue = async () => {
        try {
          const { processDuePdfRenderJobs } = require('./services/service-report/pdf-queue');
          const summary = await processDuePdfRenderJobs();
          if (summary.claimed || summary.recovered) {
            logger.info(`[service-report-pdf-queue] processed ${summary.claimed} job(s): ${summary.succeeded} succeeded, ${summary.requeued} requeued, ${summary.deferred} deferred, ${summary.failed} failed, ${summary.recovered} recovered`);
          }
        } catch (err) {
          logger.error(`[service-report-pdf-queue] processor failed: ${err.message}`);
        }
      };
      scheduledCron.scheduleTimeout(runPdfQueue, 30 * 1000).unref();
      scheduledCron.scheduleInterval(runPdfQueue, 60 * 1000).unref();
    }

    {
      const runReceiptDeliveryQueue = async () => {
        try {
          const { processDueReceiptDeliveryJobs } = require('./services/receipt-delivery-queue');
          const summary = await processDueReceiptDeliveryJobs({ limit: 10 });
          if (summary.claimed || summary.recovered) {
            logger.info(`[receipt-delivery-queue] processed ${summary.claimed} job(s): ${summary.succeeded} succeeded, ${summary.failed} failed, ${summary.recovered} recovered`);
          }
        } catch (err) {
          logger.error(`[receipt-delivery-queue] processor failed: ${err.message}`);
        }
      };
      scheduledCron.scheduleTimeout(runReceiptDeliveryQueue, 30 * 1000).unref();
      scheduledCron.scheduleInterval(runReceiptDeliveryQueue, 60 * 1000).unref();
    }

    {
      const runPaymentFailureNotifications = async () => {
        try {
          await require('./services/payment-failure-notifications')
            .processPendingPaymentFailureNotifications({ limit: 10 });
        } catch (err) {
          logger.error(`[payment-failure-notifications] processor failed: ${err.message}`);
        }
      };
      scheduledCron.scheduleTimeout(runPaymentFailureNotifications, 30 * 1000).unref();
      scheduledCron.scheduleInterval(runPaymentFailureNotifications, 60 * 1000).unref();
    }

    // Contact-correction jobs (codex #3413 r17): the durable queue behind
    // GATE_CONTACT_CORRECTION. The webhook enqueues before its ack and
    // kicks an immediate pass; this interval is the recovery guarantee —
    // it drains jobs an exiting deploy left queued/running and replays
    // reservations a crash left un-run. With the gate off the runner
    // resolves each job as gate_off, so the sweep stays cheap while dark.
    {
      const runContactCorrectionQueue = async () => {
        try {
          const { processDueContactCorrectionJobs } = require('./services/contact-correction-queue');
          const summary = await processDueContactCorrectionJobs({ limit: 3 });
          if (summary.claimed || summary.recovered || summary.promoted) {
            logger.info(`[contact-correction-queue] processed ${summary.claimed} job(s): ${summary.succeeded} succeeded, ${summary.failed} failed, ${summary.recovered} recovered, ${summary.promoted} promoted`);
          }
        } catch (err) {
          logger.error(`[contact-correction-queue] processor failed: ${err.message}`);
        }
      };
      // Immediate boot pass (codex #3413 r32): warms the queue's table-
      // readiness cache before real webhook traffic and drains anything an
      // exiting deploy left behind, so the reserve path's ordering insert
      // never waits on a first-request schema check.
      void runContactCorrectionQueue();
      scheduledCron.scheduleTimeout(runContactCorrectionQueue, 30 * 1000).unref();
      scheduledCron.scheduleInterval(runContactCorrectionQueue, 60 * 1000).unref();
    }

    // First-touch hold ledger sweep — retries abandoned release claims on
    // the first_touch_holds ledger (worker died mid post-commit DOI, or a
    // transient failure after the email review card resolved). Only holds
    // whose review question is ANSWERED release; unreviewed rows stay held
    // for an operator. (2026-07-30 email-hold lane.)
    {
      const runFirstTouchHoldSweep = async () => {
        try {
          const { sweepAbandonedFirstTouchHolds } = require('./services/lead-first-touch-resume');
          await sweepAbandonedFirstTouchHolds({ limit: 10 });
        } catch (err) {
          logger.error(`[first-touch-resume] sweep failed: ${err.message}`);
        }
      };
      scheduledCron.scheduleTimeout(runFirstTouchHoldSweep, 90 * 1000).unref();
      scheduledCron.scheduleInterval(runFirstTouchHoldSweep, 5 * 60 * 1000).unref();
    }

    // Stranded wizard-series activation sweep (codex #3504 r6) — a worker
    // dying between the booking commit and the post-commit series
    // activation leaves a billable pay-at-visit parent with no follow-ups
    // and a live quote draft. The sweep strips the stranded pricing
    // (fail-safe: price-less single visit, office converts from the live
    // draft) and rings an admin bell. No-op when nothing is stranded.
    // Backlink Manager v2 step 1: registry catch-up — (a) copies any legacy
    // seo_signup_attempts row (written by an old pod during the rolling deploy)
    // into seo_link_attempts; (b) links every board row that has no registry
    // domain/path yet (rows inserted by old pods after the migration, and by
    // the board writers until step 2 routes them through the registry
    // transactionally). Both idempotent to a fixed point; once at boot, then
    // every 6h; the signup-runner repeats (a) per run.
    {
      const linkRegistryCatchup = async () => {
        try {
          const { runExclusive } = require('./utils/cron-lock');
          await runExclusive('link-registry-catchup', async () => {
            const { backfillLegacyAttempts, backfillLegacyBoard } = require('./services/seo/link-registry-backfill');
            const db = require('./models/db');
            await backfillLegacyBoard(db, { log: (m) => logger.info(m) });
            await backfillLegacyAttempts(db, { log: (m) => logger.info(m) });
          }, { recordHealth: false });
        } catch (err) { logger.warn(`[link-registry] catch-up failed: ${err.message}`); }
      };
      scheduledCron.scheduleTimeout(linkRegistryCatchup, 90 * 1000).unref();
      scheduledCron.scheduleInterval(linkRegistryCatchup, 6 * 60 * 60 * 1000).unref();
    }
    {
      const runWizardActivationSweep = async () => {
        try {
          // runExclusive: one replica per tick (codex #3504 r10) — the
          // heal pass can re-create a missed welcome enqueue, and
          // sms_sequences has no customer/sequence unique constraint, so
          // two replicas racing the same parent could both pass the
          // hasWelcomeSequence check and double-text the customer.
          const { runExclusive } = require('./utils/cron-lock');
          await runExclusive('wizard-series-recovery-sweep', async () => {
            const { sweepStrandedWizardActivations, healActivatedFollowThroughs } = require('./services/wizard-series-activation-recovery');
            await sweepStrandedWizardActivations({ limit: 10 });
            // Second pass: re-run the idempotent post-activation
            // follow-through (tier sync, welcome, lead conversion) for
            // recently activated parents — a worker death after the
            // activation commit loses it with no other recovery path.
            await healActivatedFollowThroughs();
          });
        } catch (err) {
          logger.error(`[wizard-series-recovery] sweep failed: ${err.message}`);
        }
      };
      scheduledCron.scheduleTimeout(runWizardActivationSweep, 2 * 60 * 1000).unref();
      scheduledCron.scheduleInterval(runWizardActivationSweep, 10 * 60 * 1000).unref();
    }

    // WDO report attention sweep — exception-based bell for reports stalled
    // BEFORE send (inspection never closed out, signed-but-unsent drafts,
    // holds failing release). Quiet when clean; cross-replica
    // serialized inside the sweep itself. Runs hourly so the 6-hour
    // signed-unsent handoff threshold surfaces promptly (not up to 12 hours
    // later), with an early first run so a fresh deploy surfaces stalls.
    {
      const runWdoAttentionSweep = async () => {
        try {
          const { runWdoReportAttentionSweep } = require('./services/wdo-report-attention');
          await runWdoReportAttentionSweep();
        } catch (err) {
          logger.error(`[wdo-report-attention] sweep failed: ${err.message}`);
        }
      };
      scheduledCron.scheduleTimeout(runWdoAttentionSweep, 2 * 60 * 1000).unref();
      scheduledCron.scheduleInterval(runWdoAttentionSweep, 60 * 60 * 1000).unref();
    }

    // WDO report hold release sweep — sends a held report once its invoice is paid or covered by
    // credit (GATE_WDO_REPORT_HOLD governs creating holds; a hold already made always releases).
    // The 60-second interval is the whole mechanism: every payment path ends in invoices.status, and
    // the held -> releasing claim is one atomic update, so replicas and a manual send never both
    // deliver. No-op until a held row exists.
    {
      const runReportHoldSweep = async () => {
        try {
          const { sweepHeldReportReleases } = require('./services/project-report-hold');
          await sweepHeldReportReleases({ limit: 5 });
        } catch (err) {
          logger.error(`[report-hold] sweep failed: ${err.message}`);
        }
      };
      scheduledCron.scheduleTimeout(runReportHoldSweep, 45 * 1000).unref();
      scheduledCron.scheduleInterval(runReportHoldSweep, 60 * 1000).unref();
    }

    // Orphaned-photo reclaim — drains project_photo_delete_orphaned
    // tombstones (DB-first photo deletes whose post-commit S3 delete
    // failed). Ungated hygiene: only touches objects whose DB rows the
    // operator already deleted; serialized inside the sweep.
    {
      const runPhotoOrphanReclaim = async () => {
        try {
          const { reclaimOrphanedPhotoObjects } = require('./services/photo-orphan-reclaim');
          await reclaimOrphanedPhotoObjects();
        } catch (err) {
          logger.error(`[photo-orphan-reclaim] sweep failed: ${err.message}`);
        }
      };
      scheduledCron.scheduleTimeout(runPhotoOrphanReclaim, 3 * 60 * 1000).unref();
      scheduledCron.scheduleInterval(runPhotoOrphanReclaim, 6 * 60 * 60 * 1000).unref();
    }

    // Call recordings are processed by the every-5-minute scheduler.js
    // cron (recoverMissingRecentRecordings + processAllPending). Running
    // this interval alongside it duplicated the work (harmless only
    // thanks to the processor's token-fenced claims), so it now runs
    // ONLY as the fallback when the cron fleet is gated off — recordings
    // must still get processed in environments without GATE_CRON_JOBS.
    {
      const { isEnabled } = require('./config/feature-gates');
      if (config.nodeEnv !== 'test' && !isEnabled('cronJobs')) {
        setInterval(async () => {
          try {
            const processor = require('./services/call-recording-processor');
            if (processor.recoverMissingRecentRecordings) await processor.recoverMissingRecentRecordings();
            const result = await processor.processAllPending();
            if (result.processed > 0) {
              logger.info(`[call-proc-cron] Processed ${result.processed} pending recording(s)`);
            }
          } catch (err) {
            logger.error(`[call-proc-cron] Failed: ${err.message}`);
          }
        }, 10 * 60 * 1000).unref();
      }
    }

    // Log memory every 5 minutes to catch leaks / OOM before SIGTERM
    setInterval(() => {
      const m = process.memoryUsage();
      logger.info(`[mem] RSS: ${Math.round(m.rss/1024/1024)}MB | Heap: ${Math.round(m.heapUsed/1024/1024)}/${Math.round(m.heapTotal/1024/1024)}MB`);
    }, 5 * 60 * 1000);

    // Collective series moves: finish the post-commit effects of any
    // series_moves row whose pass died after the commit (reminder sync,
    // conflict card, board broadcast, the requested customer text) —
    // idempotent via the row's markers + lease; no-op when nothing is
    // pending. RECOVERY, not a scheduled job: it runs regardless of the
    // GATE_CRON_JOBS master gate (like the recording fallback above) —
    // the request paths that create series_moves rows are gated on
    // GATE_ADMIN_COLLECTIVE_MOVE alone, and an environment with that on and
    // the cron fleet off must still finish a dead pass (codex r11 P1).
    // Safe with the collective gate off (no rows appear).
    {
      const { runExclusive } = require('./utils/cron-lock');
      if (config.nodeEnv !== 'test') {
        // Every minute, so GATE_SERIES_MOVE_TEXT_COALESCE can release a held
        // staff series-move text when its 3-minute hold ends. Gate off: the
        // job returns before its lock except on the quarter hour, so it runs
        // exactly as the old */15 schedule did. Gate on: the quarter-hour tick
        // also releases held texts; the ticks between release only those.
        require('./utils/scheduled-cron').schedule('* * * * *', async () => {
          try {
            const quarterHour = new Date().getMinutes() % 15 === 0;
            const coalesce = require('./services/series-move-text-coalesce').enabled();
            if (!quarterHour && !coalesce) return;
            await runExclusive('series-move-effects-reconcile', async () => {
              const { reconcileSeriesMoveEffects } = require('./routes/admin-dispatch');
              const out = await reconcileSeriesMoveEffects(coalesce ? { heldTexts: quarterHour ? 'with' : 'only' } : {});
              if (out.candidates) logger.info(`[cron] series move effects reconcile: ${out.finished}/${out.candidates} finished`);
            });
          } catch (err) {
            logger.error(`[cron] series move effects reconcile failed: ${err.message}`);
          }
        }, { timezone: 'America/New_York' });
      }
    }

    // Finish request-path lawn delivery after a process exit, even with the
    // lawn visit gate off: persisted runs and renewable ownership select the
    // work and the service verifies each step's own completion state. It rides
    // the cron fleet like every other sweep, and resuming a delivery can send a
    // real customer SMS, so it is double-gated — cronJobs here, and its own
    // fail-closed GATE_LAWN_DELIVERY_RECOVERY inside the sweep.
    if (config.nodeEnv !== 'test' && require('./config/feature-gates').isEnabled('cronJobs')) {
      require('./services/lawn-visit-delivery').scheduleRecovery(require('./utils/scheduled-cron'));
    }

    // 60s Undo Send closeout sweep (GATE_FAST_COMPLETE_UNDO_SEND): drains due
    // staged_service_completions every 5s even if the gate toggles off mid-window so
    // an already-staged closeout never strands. No-op when table is empty/absent.
    if (config.nodeEnv !== 'test') {
      let stagedSweepRunning = false;
      // startWork: it can bill and text, so a deploy waits for it like a scheduled job.
      setInterval(() => scheduledCron.startWork(async () => {
        if (stagedSweepRunning) return;
        stagedSweepRunning = true;
        try {
          await require('./services/staged-service-completion').sweepDueStagedCompletions();
          // Then the linked jobs and the finish texts whose last job just closed, with their gates off too: none strands. Last, alerts no phone confirmed.
          // A failure of one does not keep the next back.
          await require('./services/linked-day-release').releaseDueGroups().finally(() => require('./services/stop-text-hold').releaseDue()).finally(() => require('./services/messaging/app-backup-text').releaseDue());
        } catch (err) {
          logger.error(`[staged-complete] sweep failed: ${err.message}`);
        } finally {
          stagedSweepRunning = false;
        }
      }), 5000).unref();
    }

    // Weekly: recompute all assessment analytics (product efficacy, protocol
    // performance, benchmarks, contradictions). Sunday 4 AM ET via node-cron —
    // the old setInterval(7 days) reset on every boot, and Railway redeploys
    // multiple times daily, so it effectively never fired. Gated like the
    // other automated jobs (GATE_CRON_JOBS) and wrapped in runExclusive so
    // overlapping deploy instances don't double-run.
    {
      if (config.nodeEnv !== 'test' && require('./config/feature-gates').isEnabled('cronJobs')) {
        const cron = require('./utils/scheduled-cron');
        const { runExclusive } = require('./utils/cron-lock');
        // Recipient double opt-in recovery sweep (gated inside the service;
        // no-op while GATE_RECIPIENT_DOUBLE_OPTIN is off): re-dispatches
        // pending asks whose fire-and-forget dispatch died before sending.
        cron.schedule('*/15 * * * *', async () => {
          try {
            await runExclusive('recipient-optin-sweep', async () => {
              await require('./services/recipient-optin').runRecipientOptinSweeps();
            });
          } catch (err) {
            logger.error(`[cron] recipient opt-in sweep failed: ${err.message}`);
          }
          try { await require('./services/tech-walkup-alerts').runScheduledWalkupSweep(runExclusive); } catch (err) { logger.error(`[cron] walkup unsent intake sweep failed: ${err.message}`); }
        }, { timezone: 'America/New_York' });

        cron.schedule('0 4 * * 0', async () => {
          try {
            await runExclusive('assessment-analytics-weekly', async () => {
              // Populate the KB↔wiki bridge BEFORE the analytics run: the
              // contradiction detector walks knowledge_bridge pairs, and
              // nothing else creates them automatically — without this the
              // detector processes an empty set forever. Deterministic name
              // matching, idempotent (createLink upserts with onConflict
              // ignore), no LLM calls. A failure never blocks analytics.
              let autoLinkError = null;
              try {
                const KnowledgeBridge = require('./services/knowledge-bridge');
                const linkStats = await KnowledgeBridge.autoLink();
                logger.info(`[cron] Knowledge bridge auto-link: ${JSON.stringify(linkStats)}`);
                if (linkStats?.errors > 0) autoLinkError = `auto-link completed with ${linkStats.errors} error(s)`;
              } catch (err) {
                autoLinkError = err.message;
                logger.error(`[cron] Knowledge bridge auto-link failed: ${err.message}`);
              }
              const analytics = require('./services/assessment-analytics');
              const results = await analytics.runAll();
              logger.info(`[cron] Weekly assessment analytics complete: ${JSON.stringify(results)}`);
              // Analytics ran either way, but a failed bridge population must
              // not record a healthy job_health row — contradiction
              // attribution is degraded until autoLink succeeds. Throw AFTER
              // runAll so the failure is recorded without blocking analytics.
              if (autoLinkError) {
                throw new Error(`knowledge bridge auto-link failed: ${autoLinkError}`);
              }
              // Each analytics leg catches internally and returns { error }
              // rather than throwing — including detectContradictions'
              // corrective un-gate, whose failure can leave a page blocked
              // with no open-row path back. Surface any failed leg so the
              // run is recorded unhealthy instead of nesting the error
              // inside a "successful" result.
              const failedLegs = Object.entries(results || {})
                .filter(([, r]) => r && r.error)
                .map(([leg, r]) => `${leg}: ${r.error}`);
              if (failedLegs.length) {
                throw new Error(`assessment analytics leg(s) failed: ${failedLegs.join('; ')}`);
              }
            });
          } catch (err) {
            logger.error(`[cron] Weekly assessment analytics failed: ${err.message}`);
          }
        }, { timezone: 'America/New_York' });

        // Daily lifecycle email sweeps ) — 10:05 AM ET. Self-healing: each
        // run syncs termite_bonds rows from newly completed bond visits.
        cron.schedule('5 10 * * *', async () => {
          try {
            await runExclusive('lifecycle-email-sweeps-daily', async () => {
              const sweeps = require('./services/lifecycle-email-sweeps');
              const results = await sweeps.runDailySweeps();
              logger.info(`[cron] Lifecycle email sweeps complete: ${JSON.stringify(results)}`);
            });
          } catch (err) {
            logger.error(`[cron] Lifecycle email sweeps failed: ${err.message}`);
          }
        }, { timezone: 'America/New_York' });

        // Nightly WaveGuard auto-tier reconciliation (owner directive
        // 2026-07-28), both directions: No-Plan customers holding upcoming
        // recurring services get their tier stamped, and label-only tiered
        // customers get realigned to their coverage — raised, lowered, or
        // cleared back to No Plan (paying members excluded — offboarding
        // owns them).
        // Tier only — no billing fields, no customer comms. No-op while
        // GATE_AUTO_WAVEGUARD_TIER is off (checked in-service).
        cron.schedule('30 2 * * *', async () => {
          try {
            await runExclusive('waveguard-tier-reconcile-nightly', async () => {
              const { reconcileRecurringTiers } = require('./services/self-booking-plan-sync');
              const result = await reconcileRecurringTiers();
              logger.info(`[cron] WaveGuard tier reconcile: ${JSON.stringify(result)}`);
            });
          } catch (err) {
            logger.error(`[cron] WaveGuard tier reconcile failed: ${err.message}`);
          }
        }, { timezone: 'America/New_York' });
      }
    }
  })();
}));

// Graceful shutdown — Railway sends SIGTERM ~30s before forced kill on
// deploy. Drain Socket.io connections first (clients see a clean
// disconnect with reason='server shutting down' rather than a transport
// error), then close the HTTP listener so in-flight requests finish.
function shutdown(signal) {
  logger.info(`[shutdown] ${signal} received, draining sockets + closing server`);
  // Start no more scheduled jobs and let the running ones finish. 19s, then up
  // to 5s for the DB pool, stays inside the 25s forced exit below. A job still
  // running after that is cut as before, and its lock goes with its connection.
  const jobsRunning = scheduledCron.stopScheduledWork();
  const jobsFinished = scheduledCron.waitForScheduledWork(19000).then((left) => {
    if (left) logger.warn(`[shutdown] ${left} of ${jobsRunning} scheduled job(s) still running, not waiting longer`);
    else logger.info(`[shutdown] scheduled jobs finished (${jobsRunning} were running)`);
  });
  // New website leads waiting on the Lead Response agent get their standard
  // reply now rather than never (the fallback lives only in this process).
  // Flushed at once, and again after in-flight requests drain (a lead
  // webhook still running now registers its fallback later). Both finish
  // before the DB pool closes: the send needs its claim row.
  const flushLeadFallbacks = () => require('./routes/lead-webhook').flushPendingLeadFallbacks(8000)
    .then((count) => { if (count) logger.info(`[shutdown] sent ${count} pending lead fallback reply(ies)`); })
    .catch(err => logger.warn(`[shutdown] lead fallback flush failed: ${err.message}`));
  const leadFallbacksFlushed = flushLeadFallbacks();
  // A call-processing pass in flight (transcription + extraction run for
  // minutes) dies with this process. Stamp its row so the next pod reclaims
  // it after 2 quiet minutes instead of 10; the pass keeps its claim until the
  // kill, so nothing overlaps it. Fail-soft; one bounded UPDATE per pass;
  // done before the pool closes.
  const callPassesMarked = (async () => {
    try {
      const processor = require('./services/call-recording-processor');
      const r = await processor.markInFlightForShutdown({ deadlineMs: 5000 });
      if (r.inFlight) logger.info(`[shutdown] call passes: ${r.inFlight} in flight, ${r.stamped} stamped, ${r.failed} not stamped`);
    } catch (err) {
      logger.warn(`[shutdown] call pass stamp failed: ${err.message}`);
    }
  })();
  io.close(() => {
    logger.info('[shutdown] Socket.io closed');
    httpServer.close(async () => {
      logger.info('[shutdown] HTTP server closed, exiting');
      await leadFallbacksFlushed;
      await flushLeadFallbacks();
      await callPassesMarked;
      await jobsFinished;
      try {
        const db = require('./models/db');
        await Promise.race([
          db.destroy(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
        ]);
        logger.info('[shutdown] DB pool closed');
      } catch (err) {
        logger.warn(`[shutdown] DB pool close skipped/failed: ${err.message}`);
      }
      process.exit(0);
    });
  });
  // Hard exit safety net if close() hangs (Railway will kill us at 30s
  // anyway; this just makes the exit reason cleaner).
  setTimeout(() => {
    logger.warn('[shutdown] forced exit after 25s');
    process.exit(1);
  }, 25000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = app;
