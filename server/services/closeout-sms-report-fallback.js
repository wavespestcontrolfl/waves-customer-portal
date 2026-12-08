'use strict';

const { shortLinkBaseUrl, isLegacyShortCode, normalizeShortCode } = require('./short-url');
const { publicPortalUrl } = require('../utils/portal-url');
const { shortlinkLegacyExpireLive } = require('../config/feature-gates');

const SENT_REPORT_CHANNELS = new Set(['sms', 'mms']);
const URL_IN_TEXT_RE = /(?:^|[\s<>"'(])((?:[a-z][a-z0-9+.-]*:\/\/)?[a-z0-9.-]+(?::\d+)?[/?][^\s<>"')]*)/gi;

function configuredPortalHosts() {
  const hosts = new Set();
  for (const raw of [shortLinkBaseUrl(), publicPortalUrl()]) {
    if (!raw) continue;
    try {
      const s = String(raw).trim();
      hosts.add(new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).host.toLowerCase());
    } catch { /* ignore malformed URL env */ }
  }
  return hosts;
}

function parsePortalUrls(text, hosts) {
  if (!text || !hosts.size) return [];
  const out = [];
  for (const m of String(text).matchAll(URL_IN_TEXT_RE)) {
    const raw = m[1].replace(/[.,;!?]+$/, '');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https:\/\//i.test(raw)) continue;
    try {
      const u = new URL(/^https:\/\//i.test(raw) ? raw : `https://${raw}`);
      if (hosts.has(u.host.toLowerCase())) out.push(u);
    } catch { /* ignore non-URL */ }
  }
  return out;
}

function isDirectReportPathname(pathname, token) {
  if (!token || !pathname) return false;
  let decoded = pathname;
  try { decoded = decodeURIComponent(pathname); } catch { /* keep raw */ }
  return pathname === `/report/${token}` || decoded === `/report/${token}`;
}

function extractShortCodeFromUrl(u) {
  const pathname = String(u?.pathname || '');
  if (!pathname.startsWith('/l/')) return null;
  const rawCode = pathname.slice(3);
  return rawCode.includes('/') ? null : normalizeShortCode(rawCode);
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
      && hosts.has(resolved.host.toLowerCase())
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
