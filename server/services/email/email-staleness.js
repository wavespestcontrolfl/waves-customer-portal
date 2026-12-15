'use strict';

// Shared 14-day freshness window for inbound email classification, auto-actions,
// expired-cursor recovery scans, and regulatory alerts. Historical mail older
// than this window is stored for search/history without burning AI spend or
// firing live alerts, drafts, quarantine, or expenses.
const STALE_EMAIL_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const STALE_EMAIL_SKIPPED = 'stale_email_skipped';

function isStaleInboundEmail(email, now = new Date()) {
  if (!email?.received_at) return false;
  const receivedMs = new Date(email.received_at).getTime();
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(receivedMs) || !Number.isFinite(nowMs)) return false;
  return (nowMs - receivedMs) > STALE_EMAIL_MAX_AGE_MS;
}

module.exports = {
  STALE_EMAIL_MAX_AGE_MS,
  STALE_EMAIL_SKIPPED,
  isStaleInboundEmail,
};
