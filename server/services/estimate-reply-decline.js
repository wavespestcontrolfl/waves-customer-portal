'use strict';

// Pure fail-closed detector for customer estimate declines & opt-outs in
// inbound emails and texts (owner ruling 2026-12-14, $0/mo, zero LLM calls).
//
// Three outcomes:
//   - 'close'   : unambiguous residential email reply to the breakup email that
//                 passed every safety guard (eligible for shadow/live close).
//   - 'no_hold' : carrier SMS STOP, bare price objection, SMS decline, or email
//                 decline that failed an auto-close guard — must NOT trigger
//                 the +7d reply-expiry extension, left for human or normal expiry.
//   - 'none'    : normal message, question, acceptance, ambiguous, or unsafe.

const MAX_AUTO_CLOSE_WORDS = 40;

const WAVES_TEMPLATE_LEAK_RE = /(?:should we close your file out|your pricing holds until|why folks choose waves|tap to watch the waves app|questions\?\s*just reply|locally owned\.\s*not private equity)/i;
const AUTO_REPLY_SUBJECT_RE = /^(?:automatic reply|auto-?reply|out of office|oof|undeliverable|delivery status notification)\b/i;
const QUOTE_BOUNDARY_RE = /^\s*(?:On .{5,140}(?:wrote|escribió):|From:\s|-----Original Message-----|Begin forwarded message|__\s*$|--\s*$)/i;
const DEVICE_FOOTER_RE = /^\s*Sent from (?:my |an |the )?(?:iPhone|iPad|Android|Yahoo|Outlook|Gmail|Mail|mobile)/i;

// Generic fail-closed veto tokens: questions, negations (other than explicit
// decline idioms), conditionals, acceptances, and service-revision requests.
const VETO_PATTERNS = [
  /\?/,
  /\b(?:not|don'?t|do not|didn'?t|won'?t|can'?t|cannot|wouldn'?t|shouldn'?t|never)\b(?!\s+(?:interested|need|needed|moving forward|going forward|proceeding|to\s+(?:move forward|proceed|go ahead|do this)))/i,
  /\b(?:if|unless|but|yet|still|maybe|might|wait|hold on|however|except|instead)\b/i,
  /\b(?:only want|looking for|interested in|thought you|approve|approved|accept|accepted|start asap|schedule|book|revised|call me|question)\b/i,
];

// Explicit walk-away / close-out rules. Bare "yes", "go ahead", and bare
// "too expensive" are deliberately excluded so acceptances and price talks
// can never be misclassified as declines.
const EXPLICIT_DECLINE_RULES = [
  {
    disposition: 'declined_competitor',
    declineReason: 'Went with competitor',
    re: /\b(?:decided to go|went|going|chose|chosen|picked|signed|hired|stayed)\s+with\s+(?:another|a different|other)\s+(?:company|provider|pest|lawn|service|vendor|contractor)\b|\b(?:will|going to)\s+find\s+another\s+(?:company|provider|service)\b|\bhired someone else\b|\bwent elsewhere\b/i,
  },
  {
    disposition: 'declined_by_customer',
    declineReason: 'Customer declined by email',
    re: /\b(?:please\s+)?(?:close|cancel)\s+(?:out\s+)?(?:my|this|the)\s+(?:estimate|quote)\b|\bplease\s+close\s+(?:it|this)(?:\s+out)?[\s.!]*$|\b(?:no thanks?|no thank you)[,.!\s]+(?:please\s+)?close\b|\bnot interested\b|\bno longer (?:need|interested|looking)\b|\bdecided (?:not to|against)\s+(?:move forward|proceed|go ahead|do this|using)\b|\b(?:we(?:'ll| will)|i(?:'ll| will|'m going to| am going to))\s+pass\b|\bdecline\s+(?:the|this|my)\s+(?:estimate|quote)\b/i,
  },
];

// Carrier SMS opt-outs and bare price objections: never auto-close, always
// block the +7d reply-expiry extension.
const NO_HOLD_ONLY_RE = /^(?:stop|stopall|unsubscribe|cancel|end|quit)[\s.!]*$|^(?:way\s+)?too\s+(?:expensive|much|high|pricey)[\s.!]*$/i;

const VETO_CLASSIFIER_CATEGORIES = new Set(['scheduling', 'complaint']);

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"');
}

function extractSenderProse(rawText, rawHtml = '') {
  const source = String(rawText || '').trim().length > 0 ? String(rawText) : stripHtmlToText(rawHtml);
  const lines = source.replace(/\r/g, '').replace(/[\u034F\u200B-\u200F\u00AD\uFEFF]+/g, '').replace(/\u00A0/g, ' ').split('\n');
  const kept = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (QUOTE_BOUNDARY_RE.test(line)) break;
    if (DEVICE_FOOTER_RE.test(line)) break;
    kept.push(line);
  }
  return kept.join('\n').replace(/\s+/g, ' ').trim();
}

function normalizeReplySubject(subject) {
  return String(subject || '').replace(/\s+/g, ' ').trim();
}

function isBreakupSubjectReply(inboundSubject, sentBreakupSubject) {
  const inbound = normalizeReplySubject(inboundSubject);
  const sent = normalizeReplySubject(sentBreakupSubject);
  if (!inbound || !sent) return false;
  if (/^(?:fwd?|fw)\s*:/i.test(inbound)) return false;
  const stripped = inbound.replace(/^(?:re\s*:\s*)+/i, '').trim();
  return stripped.length > 0 && stripped.toLowerCase() === sent.toLowerCase();
}

function matchExplicitDecline(text) {
  for (const rule of EXPLICIT_DECLINE_RULES) {
    if (rule.re.test(text)) return rule;
  }
  return null;
}

function checkAutoCloseGuards({
  authOk, isBreakupReply, wordCount, openCount, hasDeposit,
  isCommercial, hasActiveRecurring, sharedEmailCustCount, hasFutureVisit,
}) {
  if (!authOk) return { action: 'none', reason: 'unauthenticated_email' };
  if (!isBreakupReply) return { action: 'no_hold', reason: 'not_breakup_email_reply' };
  if (wordCount > MAX_AUTO_CLOSE_WORDS) return { action: 'no_hold', reason: 'reply_too_long' };
  if (openCount !== 1) return { action: 'no_hold', reason: 'ambiguous_open_estimate_count' };
  if (hasDeposit) return { action: 'no_hold', reason: 'has_active_deposit' };
  if (isCommercial) return { action: 'no_hold', reason: 'commercial_estimate' };
  if (hasActiveRecurring) return { action: 'no_hold', reason: 'active_recurring_customer' };
  if (sharedEmailCustCount !== 1) return { action: 'no_hold', reason: 'shared_or_unmatched_email' };
  if (hasFutureVisit) return { action: 'no_hold', reason: 'has_future_visit' };
  return null;
}

function hasTextVeto(prose, classifierCategory) {
  if (WAVES_TEMPLATE_LEAK_RE.test(prose)) return 'template_leak_detected';
  if (VETO_CLASSIFIER_CATEGORIES.has(String(classifierCategory || '').toLowerCase())) return 'classifier_veto';
  if (VETO_PATTERNS.some((pattern) => pattern.test(prose))) return 'veto_token_present';
  return null;
}

function classifyEstimateReplyDecline(rawOpts) {
  const opts = rawOpts || {};
  const channel = opts.channel || 'email';
  const none = (reason) => ({ action: 'none', disposition: null, declineReason: null, reason, wordCount: 0 });
  if (opts.autoSubmitted || AUTO_REPLY_SUBJECT_RE.test(normalizeReplySubject(opts.subject))) return none('auto_submitted');

  const prose = extractSenderProse(opts.bodyText || '', opts.bodyHtml || '');
  if (!prose) return none('empty_prose');
  const wordCount = prose.split(/\s+/).filter(Boolean).length;

  if (NO_HOLD_ONLY_RE.test(prose)) {
    return { action: 'no_hold', disposition: null, declineReason: null, reason: 'stop_or_bare_price_objection', wordCount };
  }
  const veto = hasTextVeto(prose, opts.classifierCategory);
  if (veto) return none(veto);

  const matched = matchExplicitDecline(prose);
  if (!matched) return none('no_decline_match');

  if (channel !== 'email') {
    return { action: 'no_hold', disposition: matched.disposition, declineReason: matched.declineReason, reason: 'sms_no_hold_only', wordCount };
  }

  const guardFailure = checkAutoCloseGuards({ ...opts, wordCount });
  if (guardFailure) {
    const keepDisposition = guardFailure.action === 'no_hold';
    return {
      action: guardFailure.action,
      disposition: keepDisposition ? matched.disposition : null,
      declineReason: keepDisposition ? matched.declineReason : null,
      reason: guardFailure.reason,
      wordCount,
    };
  }

  return {
    action: 'close',
    disposition: matched.disposition,
    declineReason: matched.declineReason,
    reason: 'unambiguous_breakup_decline',
    wordCount,
  };
}

function isDeclineOrNoHoldReply({ channel, bodyText = '', bodyHtml = '', subject = '', classifierCategory = null } = {}) {
  const verdict = classifyEstimateReplyDecline({
    channel,
    bodyText,
    bodyHtml,
    subject,
    classifierCategory,
    authOk: channel === 'email',
  });
  return verdict.action === 'no_hold' || verdict.action === 'close';
}

module.exports = {
  MAX_AUTO_CLOSE_WORDS,
  extractSenderProse,
  isBreakupSubjectReply,
  classifyEstimateReplyDecline,
  isDeclineOrNoHoldReply,
};
