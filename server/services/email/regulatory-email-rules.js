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
const DIRECT_DEADLINE_GUARD_RE = /\b(annual\s+report|past\s+due|overdue|dissolution|delinquent|late\s+fee|file\s+by|respond\s+by|your\s+(?:registration|license|permit|account|policy|filing|certification)\s+expir\w*|expir(?:es|ing)\s+(?:today|tomorrow|soon|this\s+week|in\s+\d+)|deadline|response\s+due|due\s+(?:date|by|on|within|in|today|tomorrow|soon|monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d+)|action\s+needed|final\s+notice|reauth(?:entication)?|payment\s+(?:failed|declined|due)|awarded|contract\s+award|intent\s+to\s+award|waves\s+pest\s+control)\b/i;
const GOV_BULLETIN_POSITIVE_RE = /\b(temporary\s+protected\s+status|\btps\b|training\s+schedule|webinar|newsletter|bulletin|subscribe|unsubscribe)\b/i;
const GOV_PURCHASING_SUBJECT_RE = /\b(request\s+for\s+(?:bids?|proposals?|qualifications?|quotes?)|invitation\s+to\s+bid|(?:rfb|rfp|rfq|itb)\s*#?\s*\d+|bid\s+(?:notice|opportunity|solicitation|advertisement))\b/i;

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
  const subject = String(email?.subject || '');
  if (!GOV_PURCHASING_SUBJECT_RE.test(subject)) return false;
  return !guards.realRegulatoryRe.test(haystack) && !guards.everifyComplianceRe.test(haystack);
}

function isGovBroadcastBulletin(email, haystack, guards) {
  const domain = regulatorySenderDomain(email);
  if (!domainMatches(domain, GOV_BROADCAST_BULLETIN_DOMAINS)) return false;
  const hasBroadcastSignal = Boolean(email?.list_unsubscribe) || GOV_BULLETIN_POSITIVE_RE.test(haystack);
  if (!hasBroadcastSignal) return false;
  return !guards.realRegulatoryRe.test(haystack) && !guards.everifyComplianceRe.test(haystack);
}

function isNonAllowlistedGovBlast(email, haystack, guards) {
  if (!email?.list_unsubscribe) return false;
  const domain = regulatorySenderDomain(email);
  if (!isGovernmentDomain(domain) || domainMatches(domain, REGULATORY_ALLOWLIST_DOMAINS)) return false;
  return !guards.realRegulatoryRe.test(haystack) && !guards.everifyComplianceRe.test(haystack);
}

function classifyRegulatoryDigestOnly(email, { haystack, isUrgent, realRegulatoryRe, everifyComplianceRe }) {
  if (!email || email.has_attachments === true || isUrgent) return null;
  if (WAVES_ENTITY_ID_RE.test(haystack) || DIRECT_DEADLINE_GUARD_RE.test(haystack) || everifyComplianceRe.test(haystack)) {
    return null;
  }
  const guards = { realRegulatoryRe, everifyComplianceRe };
  const rules = [
    [isGovPurchasingSolicitation, 'gov purchasing solicitation'],
    [isGovBroadcastBulletin, 'gov broadcast bulletin'],
    [isNonAllowlistedGovBlast, 'non-allowlisted gov broadcast'],
  ];
  const hit = rules.find(([fn]) => fn(email, haystack, guards));
  return hit ? hit[1] : null;
}

const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function mergePreservedDigestMeta(rawExtracted, nextPayload) {
  const clean = { ...(nextPayload && typeof nextPayload === 'object' ? nextPayload : {}) };
  delete clean.regulatory_digest_routed_at;
  delete clean.regulatory_digest_reason;
  let prev = rawExtracted && typeof rawExtracted === 'object' ? rawExtracted : null;
  if (!prev && typeof rawExtracted === 'string' && rawExtracted.trim()) {
    try { prev = JSON.parse(rawExtracted); } catch { prev = null; }
  }
  const ts = prev && typeof prev.regulatory_digest_routed_at === 'string' ? prev.regulatory_digest_routed_at : '';
  if (!ISO_TS_RE.test(ts) || !Number.isFinite(Date.parse(ts))) return clean;
  return {
    ...clean,
    regulatory_digest_routed_at: ts,
    ...(typeof prev.regulatory_digest_reason === 'string' && prev.regulatory_digest_reason
      ? { regulatory_digest_reason: prev.regulatory_digest_reason }
      : {}),
  };
}

module.exports = {
  REGULATORY_MAX_AGE_MS,
  REGULATORY_ALERT_STALE_SKIPPED,
  REGULATORY_DIGEST_ONLY,
  REGULATORY_ALLOWLIST_DOMAINS,
  GOV_BROADCAST_BULLETIN_DOMAINS,
  isStaleRegulatoryEmail,
  classifyRegulatoryDigestOnly,
  mergePreservedDigestMeta,
};
