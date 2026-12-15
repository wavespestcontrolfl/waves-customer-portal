'use strict';

const {
  isGovernmentDomain,
  domainFromAddress,
  domainMatches,
  normalizeAddress,
} = require('./spam-blocker');
const { senderMailbox } = require('./vendor-sender');

// Owner ruling 2026-12-15: never fire an urgent regulatory alarm for emails
// received more than 14 days ago (prevents historical sync/reclassify noise).
const REGULATORY_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const REGULATORY_ALERT_STALE_SKIPPED = 'regulatory_alert_stale_skipped';
const REGULATORY_DIGEST_ONLY = 'regulatory_digest_only';

// Real Florida & federal compliance/tax/licensing agencies (owner 2026-12-15):
// fresh emails from these agencies always trigger an immediate owner alert
// unless already suppressed as a known bid-portal or free-webinar flyer.
const REGULATORY_ALLOWLIST_DOMAINS = new Set([
  'sunbiz.org',
  'dos.fl.gov',
  'dos.myflorida.com',
  'fdacs.gov',
  'freshfromflorida.com',
  'floridarevenue.com',
  'floridadep.gov',
  'myfloridacfo.com',
  'myfloridalicense.com',
  'floridajobs.org',
  'irs.gov',
  'epa.gov',
  'osha.gov',
  'dol.gov',
  'ftc.gov',
  'fincen.gov',
  'sba.gov',
  'ssa.gov',
  'taxcollector.com',
]);

const GOV_BROADCAST_BULLETIN_DOMAINS = new Set(['messages.dhs.gov', 'govdelivery.com']);
const WAVES_ENTITY_ID_RE = /\b(L24000068475|JB351547)\b/i;
const GOV_PURCHASING_SENDER_RE = /\b(purchasing|procurement|solicitations?|bids?)\b/i;
const GOV_PURCHASING_SUBJECT_RE = /\b(request\s+for\s+(?:bids?|proposals?|qualifications?|quotes?)|invitation\s+to\s+bid|(?:rfb|rfp|rfq|itb)\s*#?\s*\d|bid\s+(?:notice|opportunity|solicitation|advertisement))\b/i;

function isStaleRegulatoryEmail(email, now = new Date()) {
  if (!email?.received_at) return false;
  const receivedMs = new Date(email.received_at).getTime();
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(receivedMs) || !Number.isFinite(nowMs)) return false;
  return (nowMs - receivedMs) > REGULATORY_MAX_AGE_MS;
}

function regulatorySenderDomain(email) {
  const mailbox = senderMailbox(email?.from_address) || normalizeAddress(email?.from_address);
  return domainFromAddress(mailbox);
}

function isGovPurchasingSolicitation(email, haystack, guards) {
  const domain = regulatorySenderDomain(email);
  if (!isGovernmentDomain(domain) || domainMatches(domain, REGULATORY_ALLOWLIST_DOMAINS)) return false;
  const sender = [email?.from_address, email?.from_name].filter(Boolean).join(' ');
  const subject = String(email?.subject || '');
  const matchesSolicitation = GOV_PURCHASING_SUBJECT_RE.test(subject)
    || (GOV_PURCHASING_SENDER_RE.test(sender) && /\b(bid|solicitation|procurement)\b/i.test(subject));
  if (!matchesSolicitation) return false;
  return !guards.realRegulatoryRe.test(haystack) && !guards.everifyComplianceRe.test(haystack);
}

function isGovBroadcastBulletin(email, haystack, guards) {
  const domain = regulatorySenderDomain(email);
  if (!domainMatches(domain, GOV_BROADCAST_BULLETIN_DOMAINS)) return false;
  return !guards.realRegulatoryRe.test(haystack)
    && !guards.everifyComplianceRe.test(haystack)
    && !/\bwaves\s+pest\s+control\b/i.test(haystack);
}

function isNonAllowlistedGovBlast(email, haystack, guards) {
  if (!email?.list_unsubscribe) return false;
  const domain = regulatorySenderDomain(email);
  if (!isGovernmentDomain(domain) || domainMatches(domain, REGULATORY_ALLOWLIST_DOMAINS)) return false;
  return !guards.realRegulatoryRe.test(haystack)
    && !guards.everifyComplianceRe.test(haystack)
    && !/\bwaves\s+pest\s+control\b/i.test(haystack);
}

function classifyRegulatoryDigestOnly(email, { haystack, isUrgent, realRegulatoryRe, everifyComplianceRe }) {
  if (!email || email.has_attachments === true || isUrgent) return null;
  if (WAVES_ENTITY_ID_RE.test(haystack) || everifyComplianceRe.test(haystack)) return null;
  const guards = { realRegulatoryRe, everifyComplianceRe };
  const rules = [
    [isGovPurchasingSolicitation, 'gov purchasing solicitation'],
    [isGovBroadcastBulletin, 'gov broadcast bulletin'],
    [isNonAllowlistedGovBlast, 'non-allowlisted gov broadcast'],
  ];
  const hit = rules.find(([fn]) => fn(email, haystack, guards));
  return hit ? hit[1] : null;
}

module.exports = {
  REGULATORY_MAX_AGE_MS,
  REGULATORY_ALERT_STALE_SKIPPED,
  REGULATORY_DIGEST_ONLY,
  REGULATORY_ALLOWLIST_DOMAINS,
  isStaleRegulatoryEmail,
  classifyRegulatoryDigestOnly,
};
