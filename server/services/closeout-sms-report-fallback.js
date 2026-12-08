'use strict';

const { shortLinkBaseUrl } = require('./short-url');
const { publicPortalUrl } = require('../utils/portal-url');

const SENT_REPORT_CHANNELS = new Set(['sms', 'mms']);
const URL_IN_TEXT_RE = /(?:[a-z][a-z0-9+.-]*:\/\/)?([a-z0-9.-]+(?::\d+)?)(\/[^\s<>"')]*)/gi;
const SHORT_CODE_PATH_RE = /^\/l\/([A-Za-z0-9_-]+)$/;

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
    const raw = m[0].replace(/[.,;!?]+$/, '');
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
  const m = SHORT_CODE_PATH_RE.exec(u?.pathname || '');
  return m ? m[1] : null;
}

function shortTargetMatchesReport(targetUrl, token, hosts) {
  const s = String(targetUrl || '').trim();
  if (!s || !token || (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https:\/\//i.test(s))) return false;
  try {
    const u = new URL(/^https:\/\//i.test(s) ? s : `https://${s}`);
    return hosts.has(u.host.toLowerCase()) && isDirectReportPathname(u.pathname, token);
  } catch { return false; }
}

function bodyContainsReportLink(urls, token, reportShortCodes, hosts) {
  if (!token || !urls.length) return false;
  if (urls.some((u) => isDirectReportPathname(u.pathname, token))) return true;
  const rows = Array.isArray(reportShortCodes) ? reportShortCodes : [];
  const validCodes = new Set(
    rows.filter((sc) => sc?.code && shortTargetMatchesReport(sc.target_url, token, hosts)).map((sc) => sc.code),
  );
  return urls.some((u) => validCodes.has(extractShortCodeFromUrl(u)));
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

/**
 * Determine whether a skipped email report delivery was satisfied by a sent
 * SMS/MMS completion message carrying this record's exact portal report URL.
 */
function sentBodyText(tokenNotes) {
  return String(tokenNotes.sentSmsBody || tokenNotes.completionSmsBody || '');
}

function evaluateSmsReportFallback({
  tokenRecord, tokenNotes = {}, skipReason, reportShortCodes, reportShortCodesLookupFailed,
}) {
  const ch = String(tokenNotes.sentSmsChannel || '').trim().toLowerCase();
  if (skipReason !== 'delivery_skipped_no_recipient'
    || tokenNotes.completionSmsStatus !== 'sent'
    || tokenNotes.completionSmsDeliveryUnverifiedAt
    || (ch && !SENT_REPORT_CHANNELS.has(ch))) {
    return null;
  }
  const hosts = configuredPortalHosts();
  const urls = parsePortalUrls(sentBodyText(tokenNotes), hosts);
  const token = String(tokenRecord?.report_view_token || '').trim();
  if (bodyContainsReportLink(urls, token, reportShortCodes, hosts)) {
    return ch ? doneFallback(tokenNotes, ch) : { state: 'unknown', reason: 'completion_channel_unknown' };
  }
  return reportShortCodesLookupFailed && urls.some(extractShortCodeFromUrl)
    ? { state: 'unknown', reason: 'report_short_codes_lookup_failed' }
    : null;
}

module.exports = {
  hasDirectReportLink,
  extractPortalShortCodes,
  evaluateSmsReportFallback,
};
