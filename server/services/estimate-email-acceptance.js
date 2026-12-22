'use strict';

// Fail-closed detector for customer email replies clearly accepting ONE open
// estimate (owner 2026-12-21, $0/mo, zero LLM, office bell only — never
// auto-accepts, books, bills, or messages the customer).
const { extractSenderProse, normalizeReplySubject } = require('./estimate-reply-decline');
const { replyAnchorDate, subjectMentionsSlug } = require('./estimate-expiry-reply-guard');
const { isInternalEmailRecipient } = require('../utils/internal-email-recipients');
const { hasAlignedAuth } = require('./email/inbox-hygiene');
const { domainFromAddress } = require('./email/spam-blocker');

const MAX_ACCEPT_WORDS = 40;
const AUTO_REPLY_SUBJECT_RE = /^(?:automatic reply|auto-?reply|out of office|oof|undeliverable|delivery status notification)\b/i;
const WAVES_TEMPLATE_LEAK_RE = /(?:should we close your file out|your pricing holds until|why folks choose waves|tap to watch the waves app|questions\?\s*just reply|locally owned\.\s*not private equity)/i;
const ESTIMATE_SUBJECT_RE = /\b(?:estimate|quote|proposal)\b/i;
const ANY_SLUG_RE = /\bEST-\d{4}-\d+\b/i;
const CONTACT_EMAIL_COLS = ['email', 'service_contact_email', 'service_contact2_email', 'service_contact3_email'];

const ACCEPT_VETO_PATTERNS = [
  /\?/,
  /\b(?:if|unless|but|however|except|instead|maybe|might|wait|hold\s+on|pending|depends|question|change|revised?|adjust|lower|discount|cheaper|different|modify|update)\b/i,
  /\b(?:before|once|after|until|when|whenever|provided|assuming|as\s+long\s+as|so\s+long\s+as|only\s+when|first|confirm|clarify|verify|explain|send\s+(?:me|us|over)?\s*(?:the\s+)?(?:terms|contract|details|breakdown|copy|info|information|paperwork|agreement))\b/i,
  /\b(?:check\s+with|talk\s+(?:to|with)|discuss|husband|wife|spouse|partner|hoa|board|boss|manager|landlord|think\s+about|let\s+you\s+know|get\s+back|not\s+sure)\b/i,
  /\b(?:not|no|don'?t|do\s+not|didn'?t|won'?t|can'?t|cannot|wouldn'?t|shouldn'?t|never|decline|declined|pass|cancel|close\s+out|unsubscribe|stop|another\s+company|went\s+with)\b/i,
];

const CLEAR_ACCEPT_PATTERNS = [
  /\b(?:i|we)\s+(?:approve|accept|approved|accepted)\b/i,
  /^(?:(?:hi|hello|hey)(?:\s+[a-z]{2,20})?[,:\-\s]+)?(?:approved?|accepted?)(?:\b|[,!.\s])/i,
  /\b(?:i|we)(?:'d|\s+would|\s+want|\s+are\s+ready|'re\s+ready)?\s+(?:like\s+to\s+|want\s+to\s+)?(?:move\s+forward|go\s+ahead|proceed|get\s+started|start\s+service|sign\s+up)\b/i,
  /\b(?:please\s+)?(?:go\s+ahead(?:\s+and\s+(?:schedule|book|start|proceed))?|start\s+asap|schedule\s+(?:it|us|me|this|the\s+(?:service|job|treatment))|book\s+(?:it|us|me|this|the\s+(?:service|job|treatment))|sign\s+(?:me|us)\s+up|let'?s\s+(?:do\s+it|move\s+forward|proceed|get\s+started|go\s+ahead))\b/i,
];

function classifyEstimateEmailAcceptance({ bodyText = '', bodyHtml = '', subject = '', autoSubmitted = false } = {}) {
  if (autoSubmitted || AUTO_REPLY_SUBJECT_RE.test(normalizeReplySubject(subject))) {
    return { accepted: false, reason: 'auto_submitted', snippet: '' };
  }
  const prose = extractSenderProse(bodyText, bodyHtml);
  if (!prose) return { accepted: false, reason: 'empty_prose', snippet: '' };
  if (WAVES_TEMPLATE_LEAK_RE.test(prose)) return { accepted: false, reason: 'template_leak', snippet: '' };
  const wordCount = prose.split(/\s+/).filter(Boolean).length;
  if (wordCount > MAX_ACCEPT_WORDS) return { accepted: false, reason: 'reply_too_long', snippet: '' };
  if (ACCEPT_VETO_PATTERNS.some((re) => re.test(prose))) {
    return { accepted: false, reason: 'veto_present', snippet: '' };
  }
  if (!CLEAR_ACCEPT_PATTERNS.some((re) => re.test(prose))) {
    return { accepted: false, reason: 'no_clear_acceptance', snippet: '' };
  }
  return { accepted: true, reason: 'clear_email_acceptance', snippet: prose.slice(0, 120) };
}

function isStrictVerifiedInbound(email) {
  const from = String(email?.from_address || '').trim().toLowerCase();
  if (!from || isInternalEmailRecipient(from)) return false;
  if (email?.list_unsubscribe) return false;
  return hasAlignedAuth(email?.authentication_results, domainFromAddress(from), { strict: true });
}

async function resolveSenderCustomerIds(conn, fromLower, customerId) {
  const ids = new Set(customerId ? [String(customerId)] : []);
  const rows = await conn('customers')
    .whereNull('deleted_at')
    .where((q) => {
      CONTACT_EMAIL_COLS.forEach((col, i) => {
        if (i === 0) q.whereRaw(`LOWER(${col}) = ?`, [fromLower]);
        else q.orWhereRaw(`LOWER(${col}) = ?`, [fromLower]);
      });
    })
    .select('id');
  for (const r of rows || []) if (r?.id) ids.add(String(r.id));
  return [...ids];
}

function subjectNamesDifferentEstimate(subject, est) {
  const s = String(subject || '');
  if (!ANY_SLUG_RE.test(s)) return false;
  const slug = String(est?.estimate_slug || '').trim();
  return !slug || !subjectMentionsSlug(s, slug);
}

const PROSE_ESTIMATE_REF_RE = /\b(estimate|quote|proposal|est-[a-z0-9-]+)\b/i;

function replyConcernsEstimate(subject, prose, est) {
  const s = String(subject || '');
  const slug = String(est?.estimate_slug || '').trim();
  if (slug && subjectMentionsSlug(s, slug)) return true;
  if (ESTIMATE_SUBJECT_RE.test(s)) return true;
  const p = String(prose || '');
  if (slug && subjectMentionsSlug(p, slug)) return true;
  return PROSE_ESTIMATE_REF_RE.test(p);
}

function isReplyEligibleForEstimate(email, est, prose) {
  if (subjectNamesDifferentEstimate(email.subject, est)) return false;
  const anchor = replyAnchorDate(est);
  const receivedMs = email.received_at ? new Date(email.received_at).getTime() : NaN;
  if (anchor && Number.isFinite(receivedMs) && receivedMs < anchor.getTime()) return false;
  return replyConcernsEstimate(email.subject, prose, est);
}

async function loadOpenEstimatesForSender(conn, fromLower, customerIds) {
  return conn('estimates')
    .whereIn('status', ['sent', 'viewed'])
    .whereNull('archived_at')
    .whereNull('accepted_at')
    .whereNull('declined_at')
    .andWhere((q) => {
      q.whereRaw('LOWER(customer_email) = ?', [fromLower]);
      if (customerIds.length) q.orWhereIn('customer_id', customerIds);
    })
    .select('id', 'estimate_slug', 'customer_id', 'customer_name', 'customer_email', 'sent_at', 'created_at', 'estimate_data')
    .limit(3);
}

function classifyInboundEmail(email) {
  const hasFullBody = Boolean((email.body_text && String(email.body_text).trim())
    || (email.body_html && String(email.body_html).trim()));
  return classifyEstimateEmailAcceptance({
    bodyText: email.body_text || (hasFullBody ? '' : (email.snippet || '')),
    bodyHtml: email.body_html || '',
    subject: email.subject || '',
    autoSubmitted: Boolean(email.auto_submitted),
  });
}

async function detectEstimateEmailAcceptance(conn, email, opts = {}) {
  if (!email || !isStrictVerifiedInbound(email)) return null;
  const verdict = classifyInboundEmail(email);
  if (!verdict.accepted) return null;

  const fromLower = String(email.from_address || '').trim().toLowerCase();
  const customerIds = await resolveSenderCustomerIds(conn, fromLower, opts.customerId || email.customer_id);
  const openRows = await loadOpenEstimatesForSender(conn, fromLower, customerIds);
  // Strict single-open-quote rule: 0 or several open quotes -> no "accepted" bell.
  if (openRows?.length !== 1 || !isReplyEligibleForEstimate(email, openRows[0], verdict.snippet)) return null;

  return {
    estimate: openRows[0],
    snippet: verdict.snippet,
    receivedAt: email.received_at || new Date().toISOString(),
  };
}

function buildEstimateEmailAcceptedPayload({ email, fromName, subject, customerId = null, match }) {
  return {
    fromName: fromName || email.from_address,
    subject,
    snippet: match.snippet,
    estimateId: match.estimate.id,
    estimateSlug: match.estimate.estimate_slug || null,
    emailId: email.id,
    ...(email.gmail_id ? { gmailId: email.gmail_id } : {}),
    customerId: customerId || match.estimate.customer_id || null,
    receivedAt: match.receivedAt,
  };
}

module.exports = {
  MAX_ACCEPT_WORDS,
  classifyEstimateEmailAcceptance,
  detectEstimateEmailAcceptance,
  buildEstimateEmailAcceptedPayload,
};
