const { SERVICE_ESTIMATE_SLUGS } = require('../config/estimate-marketing-redirects');

function isServiceOutlinePath(reqPath = '') {
  return /^\/service-outlines\/[A-Za-z0-9_-]{43}\/?$/.test(String(reqPath || ''));
}

// Public tokenized lawn diagnostic report — 32-hex token, customer-facing.
function isLawnReportPath(reqPath = '') {
  return /^\/lawn-report\/[a-f0-9]{32}\/?$/.test(String(reqPath || ''));
}

// Public tokenized pest identification report — same bearer-token contract as
// the lawn report.
function isPestReportPath(reqPath = '') {
  return /^\/pest-report\/[a-f0-9]{32}\/?$/.test(String(reqPath || ''));
}

// Public tokenized post-service report shells: the customer report
// (/report/<32-hex token>) and the project report
// (/report/project/<slug>-<token prefix>). The token is a bearer credential in
// the URL, so these document pages must never be indexed/archived.
function isServiceReportPath(reqPath = '') {
  const value = String(reqPath || '');
  return /^\/report\/[a-f0-9]{32}\/?$/i.test(value)
    || /^\/report\/project\/[a-z0-9-]+\/?$/i.test(value)
    || /^\/report\/inspector\/[^/]+\/*$/i.test(routerDecodedPath(value))
    // Recap player carries the same bearer report token in the URL.
    || /^\/recap\/[a-f0-9]{32}\/?$/i.test(value)
    || /^\/visit\/[a-f0-9]{64}\/?$/.test(value);
}

// Public tokenized customer estimate page. The token is a bearer credential in
// the URL and the page renders the customer's address + quoted pricing, so the
// React-served estimate must carry the same noindex the legacy server-HTML page
// set via its <meta name="robots" content="noindex">. Estimate tokens come in
// multiple formats — 32-hex (randomBytes(16), admin) AND slug-style
// `${nameSlug}-${shortId}` (SMS/lead intake) — so matching a token SHAPE would
// miss formats and leak. Instead, treat ANY single-segment /estimate/<x> as a
// sensitive customer quote EXCEPT the known public marketing service slugs
// (permanently redirected to wavespestcontrol.com). Over-noindexing a marketing page is a minor SEO cost;
// under-noindexing a real estimate leaks address + pricing, so default to
// noindex. The estimate's own "Book a free Waves Assessment first" page
// (/estimate/<token>/assessment) carries the
// same bearer token and the customer's name and address, so it is the same
// sensitive page; case-insensitive, as the client router matches it.
function isEstimatePath(reqPath = '') {
  const match = /^\/estimate\/([^/]+)(?:\/assessment)?\/?$/i.exec(String(reqPath || ''));
  if (!match) return false;
  return !SERVICE_ESTIMATE_SLUGS.has(match[1].toLowerCase());
}

// Public digital business card — 64-hex bearer token for the life of the
// customer (customer_cards.share_token), so the shell must never be
// indexed/archived and must not leak the token via Referer.
function isCardPath(reqPath = '') {
  return /^\/card\/[a-f0-9]{64}\/?$/.test(String(reqPath || ''));
}

// Public new-home postcard page (/h/<32-hex token>) — the token is mail_prospects.page_token, a bearer credential printed
// as a QR code, and the page renders the home's street address and a quoted price (GET /api/public/home/:token, GATE_MAIL_HOME_PAGE).
// Same contract as the card shell: never indexed/archived, token never leaks via Referer, no caching.
// The client route /h/:token matches the decoded path with no regard to case or extra trailing slashes, and for any
// token, so this matches the same way (as isCareersOfferPath does): every document that opens the page carries the
// headers, and a bad token only shows the not-available page under them.
function isMailHomePath(reqPath = '') {
  return /^\/h\/[^/]+\/*$/i.test(routerDecodedPath(reqPath));
}

// Public "secure your appointment" card-capture page — bearer token
// (appointment_card_requests.token) on a payment-adjacent surface, so the
// shell must never be indexed/archived and must not leak the token via
// Referer (matches the API route's headers in secure-card-public.js). Two
// minted shapes, same as secure-card-public's TOKEN_RE: 22-char base64url
// (current) and 64-hex (legacy links already texted).
function isSecureCardPath(reqPath = '') {
  return /^\/secure\/(?:[A-Za-z0-9_-]{22}|[a-f0-9]{64})\/?$/.test(String(reqPath || ''));
}

// Public tokened price-change notice page — 32-hex bearer token
// (price_change_notices.notice_token) showing the customer's name and
// billing amounts, so the shell must never be indexed/cached and must not
// leak the token via Referer. Case-insensitive to match the public API's
// TOKEN_RE (price-change-public.js), which accepts uppercased tokens.
function isPriceChangeNoticePath(reqPath = '') {
  return /^\/price-change\/[a-f0-9]{32}\/?$/i.test(String(reqPath || ''));
}

// Public contract-signing shell (/contract/<token>) — the token is a bearer
// credential (contracts-public.js accepts 32–160 chars) and the page renders
// the customer's name, payment-method label, and agreement terms. The API
// layer already sends the full noStore header set; this covers the SPA HTML
// document itself, which previously shipped with none of them.
function isContractPath(reqPath = '') {
  return /^\/contract\/[A-Za-z0-9_-]{32,160}\/?$/.test(String(reqPath || ''));
}

// Public appointment page (/appointment/<64-hex>) — the token is
// scheduled_services.reschedule_token, a bearer credential that lets the
// holder CONFIRM or reschedule the visit, and the page renders the
// customer's date, arrival window and technician. Same contract as the card
// and secure-card shells: the API routes already send the full noStore set
// (appointment-public.js), but the SPA HTML document itself shipped with
// none of it, so an indexed page or a Referer header could hand the token
// to a third party.
function isAppointmentPath(reqPath = '') {
  return /^\/appointment\/[a-f0-9]{64}\/?$/.test(String(reqPath || ''));
}

// Public self-serve re-service scheduler (/reservice/<64-hex>) — the token
// is customers.reservice_token, a STANDING bearer credential for the life of
// the customer (like the /card token), and the page renders the customer's
// first name and open slots around their address. Same contract as the card
// shell: never indexed/archived, token never leaks via Referer, no caching.
function isReservicePath(reqPath = '') {
  return /^\/reservice\/[a-f0-9]{64}\/?$/.test(String(reqPath || ''));
}

// Public moving page (/moving/<48-hex>) — the token is customer_moves.token,
// a bearer credential the office texts or emails to a customer who is moving;
// the page shows the customer's first name and plan service names. Same
// contract as the reservice shell: never indexed/archived, token never leaks
// via Referer, no caching.
function isMovingPath(reqPath = '') {
  return /^\/moving\/[^/]+\/*$/i.test(routerDecodedPath(reqPath));
}

// Public lead consultation-booking page (/inspection/<leadId>.<exp>.<sig>) —
// the token is a signed lead-consultation token (utils/lead-consultation-
// token.js) carrying the lead id, and the page renders the lead's first
// name and open slots around their address. Same contract as the reservice
// shell: never indexed/archived, token never leaks via Referer, no caching.
// Matched on the DECODED path and without requiring the token's dot shape
// (Codex #4737 r16 P2): a percent-encoded token (%2E for the dots) still
// reaches the page, so every /inspection/<segment> gets the headers.
function isInspectionPath(reqPath = '') {
  let p = String(reqPath || '');
  try { p = decodeURIComponent(p); } catch { /* malformed escape — match the raw path */ }
  return /^\/inspection\/[^/]+\/?$/i.test(p);
}

// Public interview self-scheduling page — 64-hex bearer token
// (job_applications.interview_token) that books or withdraws the applicant's
// interview and renders their first name + slot, so the shell must never be
// indexed/archived and must not leak the token via Referer (matches the
// /api/public/careers/interview headers in server/index.js). Matched the same
// way react-router 6 matches /careers/interview/:token (decoded, case-
// insensitive, extra trailing slashes, any token) so every document that opens
// the page carries the headers, matching isCareersOfferPath.
function isCareersInterviewPath(reqPath = '') {
  return /^\/careers\/interview\/[^/]+\/*$/i.test(routerDecodedPath(reqPath));
}

// The path as the browser router (react-router 6) matches it: each segment percent-decoded, an encoded slash kept
// inside its segment, and a malformed path left as it is.
function routerDecodedPath(reqPath) {
  const value = String(reqPath || '');
  try {
    return value.split('/').map((segment) => decodeURIComponent(segment).replace(/\//g, '%2F')).join('/');
  } catch {
    return value;
  }
}

// Public job-offer page — 64-hex bearer token (job_offers.token) that signs, declines or asks for another date on the
// applicant's offer and renders their first name, pay and start date, so the shell gets the same headers as the interview
// page (matches the /api/public/careers/offer headers in server/index.js; GATE_JOB_OFFERS).
// The client route /careers/offer/:token matches the decoded path with no regard to case or extra trailing slashes, and
// for any token, so this matches the same way: every document that opens the offer page carries the headers, and a bad
// token only shows the not-valid page under them.
function isCareersOfferPath(reqPath = '') {
  return /^\/careers\/offer\/[^/]+\/*$/i.test(routerDecodedPath(reqPath));
}

// The portal home, login, and booking pages are app doors, not search results.
// GSC audit 2026-10-22: Google indexed portal.wavespestcontrol.com/ and /login
// (102 impressions in 90 days) beside the marketing site.
// GSC audit 2026-11-28: portal.wavespestcontrol.com/book?service=pest_control
// also surfaced in Search Analytics beside www.wavespestcontrol.com/book/.
function isPortalEntryPath(reqPath) {
  return /^\/(?:(?:login|book)\/*)?$/i.test(routerDecodedPath(reqPath));
}

function applySensitiveSpaHeaders(reqPath, res) {
  if (isPortalEntryPath(reqPath)) {
    res.set('X-Robots-Tag', 'noindex');
    return;
  }
  if (isServiceOutlinePath(reqPath)) {
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.set('Referrer-Policy', 'no-referrer');
    return;
  }
  if (isLawnReportPath(reqPath) || isPestReportPath(reqPath) || isServiceReportPath(reqPath) || isEstimatePath(reqPath) || isCardPath(reqPath) || isMailHomePath(reqPath) || isSecureCardPath(reqPath) || isPriceChangeNoticePath(reqPath) || isContractPath(reqPath) || isAppointmentPath(reqPath) || isReservicePath(reqPath) || isMovingPath(reqPath) || isInspectionPath(reqPath) || isCareersInterviewPath(reqPath) || isCareersOfferPath(reqPath)) {
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Cache-Control', 'no-store');
  }
}

module.exports = {
  isPortalEntryPath,
  isCareersInterviewPath,
  isCareersOfferPath,
  applySensitiveSpaHeaders,
  isServiceOutlinePath,
  isLawnReportPath,
  isPestReportPath,
  isServiceReportPath,
  isEstimatePath,
  isCardPath,
  isMailHomePath,
  isSecureCardPath,
  isPriceChangeNoticePath,
  isContractPath,
  isAppointmentPath,
  isReservicePath,
  isMovingPath,
  isInspectionPath,
};
