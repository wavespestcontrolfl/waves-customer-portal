'use strict';

const { isLegacyShortCode, normalizeShortCode } = require('./short-url');
const { ownedPortalHosts } = require('./composer-customer-links');
const { shortlinkLegacyExpireLive } = require('../config/feature-gates');

const SENT_REPORT_CHANNELS = new Set(['sms', 'mms']);
const REPORT_PATH_RE = /^\/report\/([^/]+)\/?$/i;
const SHORTLINK_PATH_RE = /^\/l\/([^/]+)\/?$/i;
const WRAPPING_OPEN_RE = /^[([<'"`]+/;
const WRAPPING_CLOSE_RE = /[.,;:!?)\]}>'"`]+$/;
const LABEL_PREFIX_RE = /^[a-z][a-z0-9_-]*:(?!\/\/)/i;

function hostKey(host) {
  return String(host || '').toLowerCase().replace(/\.$/, '');
}

function configuredPortalHosts() {
  try {
    return new Set(ownedPortalHosts());
  } catch {
    return new Set();
  }
}

function extractCandidateUrl(token) {
  let core = String(token || '').replace(WRAPPING_OPEN_RE, '').replace(WRAPPING_CLOSE_RE, '');
  if (!core || core.includes('\\')) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(core)) {
    core = core.replace(LABEL_PREFIX_RE, '');
  }
  if (!core || (/^[a-z][a-z0-9+.-]*:\/\//i.test(core) && !/^https:\/\//i.test(core))) return null;
  return core;
}

function parsePortalUrls(text, hosts) {
  if (!text || !hosts.size) return [];
  const out = [];
  for (const rawToken of String(text).split(/\s+/)) {
    const core = extractCandidateUrl(rawToken);
    if (!core) continue;
    try {
      const u = new URL(/^https:\/\//i.test(core) ? core : `https://${core}`);
      if (u.protocol === 'https:' && !u.username && !u.password && hosts.has(hostKey(u.host))) {
        out.push(u);
      }
    } catch { /* ignore non-URL */ }
  }
  return out;
}

function isDirectReportPathname(pathname, token) {
  if (!token || !pathname) return false;
  const match = REPORT_PATH_RE.exec(String(pathname));
  if (!match) return false;
  if (match[1] === token) return true;
  try { return decodeURIComponent(match[1]) === token; } catch { return false; }
}

function extractShortCodeFromUrl(u) {
  const match = SHORTLINK_PATH_RE.exec(String(u?.pathname || ''));
  return match ? normalizeShortCode(match[1]) : null;
}

function isShortCodeActiveAt(sc, code, sentAtMs) {
  if (typeof shortlinkLegacyExpireLive === 'function' && shortlinkLegacyExpireLive() && isLegacyShortCode(code)) {
    return false;
  }
  if (!sc.expires_at) return true;
  const expMs = Date.parse(sc.expires_at);
  return Number.isFinite(sentAtMs) && (!Number.isFinite(expMs) || expMs > sentAtMs);
}

function shortUrlRedirectsToReport(shortUrl, sc, token, hosts, sentAtMs) {
  if (!sc || !token) return false;
  const code = normalizeShortCode(sc.code);
  const target = String(sc.target_url || '').trim();
  if (!code || !target || !isShortCodeActiveAt(sc, code, sentAtMs)) return false;
  try {
    // Match browser redirect resolution verbatim from /l/:code instead of assuming a scheme.
    const resolved = new URL(target, shortUrl);
    return resolved.protocol === 'https:'
      && hosts.has(hostKey(resolved.host))
      && isDirectReportPathname(resolved.pathname, token);
  } catch { return false; }
}

function bodyContainsReportLink(urls, token, reportShortCodes, hosts, sentAtMs) {
  if (!token || !urls.length) return false;
  if (urls.some((u) => isDirectReportPathname(u.pathname, token))) return true;
  const byCode = new Map();
  for (const sc of (Array.isArray(reportShortCodes) ? reportShortCodes : [])) {
    const code = normalizeShortCode(sc?.code);
    if (code && !byCode.has(code)) byCode.set(code, sc);
  }
  return urls.some((u) => shortUrlRedirectsToReport(
    u,
    byCode.get(extractShortCodeFromUrl(u)),
    token,
    hosts,
    sentAtMs,
  ));
}

function hasDirectReportLink(body, token) {
  const cleanToken = String(token || '').trim();
  if (!body || !cleanToken) return false;
  return parsePortalUrls(body, configuredPortalHosts()).some((u) => isDirectReportPathname(u.pathname, cleanToken));
}

function extractPortalShortCodes(body) {
  const urls = parsePortalUrls(body, configuredPortalHosts());
  return [...new Set(urls.map(extractShortCodeFromUrl).filter(Boolean))];
}

function doneFallback(n, ch) {
  const smsType = n.sentSmsType ?? n.completionSmsType ?? null;
  return {
    state: 'done',
    reason: 'delivery_sent_via_sms',
    channel: ch,
    smsType: smsType == null ? null : String(smsType),
    sentAtRaw: n.completionSmsDeferredDeliveredAt || n.sentSmsAt || null,
  };
}

function resolveVerifiedReportLink({
  tokenRecord, tokenNotes, ch, reportShortCodes, reportShortCodesLookupFailed,
}) {
  const hosts = configuredPortalHosts();
  const urls = parsePortalUrls(tokenNotes.sentSmsBody, hosts);
  const rawToken = tokenRecord && tokenRecord.report_view_token ? tokenRecord.report_view_token : '';
  const token = String(rawToken).trim();
  const sentAtRaw = tokenNotes.completionSmsDeferredDeliveredAt || tokenNotes.sentSmsAt;
  const sentAtMs = sentAtRaw ? Date.parse(sentAtRaw) : Number.NaN;
  if (bodyContainsReportLink(urls, token, reportShortCodes, hosts, sentAtMs)) {
    return ch ? doneFallback(tokenNotes, ch) : { state: 'unknown', reason: 'completion_channel_unknown' };
  }
  return reportShortCodesLookupFailed && urls.some(extractShortCodeFromUrl)
    ? { state: 'unknown', reason: 'report_short_codes_lookup_failed' }
    : null;
}

/**
 * Determine whether a skipped email report delivery was satisfied by a sent
 * SMS/MMS completion message carrying this record's exact portal report URL.
 */
function evaluateSmsReportFallback({
  tokenRecord, tokenNotes, skipReason, reportShortCodes, reportShortCodesLookupFailed,
}) {
  const notes = tokenNotes || {};
  const ch = String(notes.sentSmsChannel || '').trim().toLowerCase();
  if (skipReason !== 'delivery_skipped_no_recipient'
    || notes.completionSmsStatus !== 'sent'
    || notes.completionSmsDeliveryUnverifiedAt) return null;
  if (ch && !SENT_REPORT_CHANNELS.has(ch)) return null;
  if (!notes.sentSmsBody) {
    return notes.completionSmsDeferredDeliveredAt ? { state: 'unknown', reason: 'deferred_sms_body_unavailable' } : null;
  }
  return resolveVerifiedReportLink({
    tokenRecord, tokenNotes: notes, ch, reportShortCodes, reportShortCodesLookupFailed,
  });
}

module.exports = {
  hasDirectReportLink,
  extractPortalShortCodes,
  evaluateSmsReportFallback,
};
