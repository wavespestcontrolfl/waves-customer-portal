'use strict';

// Pure fail-closed detector for customer estimate declines & opt-outs (owner 2026-12-14, $0/mo, zero LLM).
// Outcomes: 'close' (safe residential breakup decline), 'no_hold' (blocks +7d expiry hold), or 'none'.
const MAX_AUTO_CLOSE_WORDS = 40;
const WAVES_TEMPLATE_LEAK_RE = /(?:should we close your file out|your pricing holds until|why folks choose waves|tap to watch the waves app|questions\?\s*just reply|locally owned\.\s*not private equity)/i;
const AUTO_REPLY_SUBJECT_RE = /^(?:automatic reply|auto-?reply|out of office|oof|undeliverable|delivery status notification)\b/i;
const QUOTE_BOUNDARY_RE = /^\s*(?:On .{5,140}(?:wrote|escribió):|From:\s|-----Original Message-----|Begin forwarded message|__\s*$|--\s*$)/i;
const DEVICE_FOOTER_RE = /^\s*Sent from (?:my |an |the )?(?:iPhone|iPad|Android|Yahoo|Outlook|Gmail|Mail|mobile)/i;
const VETO_PATTERNS = [
  /\?/,
  /\b(?:not|don'?t|do not|didn'?t|won'?t|can'?t|cannot|wouldn'?t|shouldn'?t|never)\b(?!\s+(?:interested|need|needed|moving forward|going forward|proceeding|to\s+(?:move forward|proceed|go ahead|do this)))/i,
  /\b(?:if|unless|but|yet|still|maybe|might|wait|hold on|however|except|instead)\b/i,
  /\b(?:only want|looking for|interested in|thought you|approve|approved|accept|accepted|start asap|schedule|book|revised|call me|question)\b/i,
  /\b(?:husband|wife|spouse|partner|hoa|board|boss|manager|landlord|discuss|review|talk\s+(?:to|with)|let\s+you\s+know|get\s+back|think\s+about)\b/i,
  /\b(?:keep\s+(?:this|it|my|the)|leave\s+(?:this|it|my|the)\s+open|last\s+year|previously|before|earlier|already\s+had)\b/i,
];
const COURTESY_SENTENCE_RE = /^(?:(?:hi|hello|hey)(?:\s+[a-z]{2,20})?|(?:thanks?|thank\s+you)(?:\s+(?:so\s+much|very\s+much|again|anyway))?(?:\s+for\s+(?:your\s+(?:time|patience|help|quote|estimate|follow[\s-]?up)|reaching\s+out|following\s+up|getting\s+back(?:\s+to\s+(?:me|us))?))?|(?:much\s+)?appreciated?|appreciate\s+(?:it|your\s+(?:time|help|patience))|sorry(?:\s+about\s+that)?|have\s+a\s+(?:great|good|nice|wonderful)\s+(?:day|week|weekend)|(?:best|kind\s+regards|regards|sincerely|cheers)(?:[,\s]+[a-z]{2,20}){0,2})$/i;
const LEADING_COURTESY_RE = /^(?:(?:hi|hello|hey)(?:\s+[a-z]{2,20})?|sorry(?:\s+about\s+that)?|no\s+thanks?|no\s+thank\s+you|(?:thanks?|thank\s+you)(?:\s+(?:so\s+much|very\s+much|again|anyway))?)[,:\-\s]+/i;
const TRAILING_COURTESY_RE = /[,:\-\s]+(?:(?:thanks?|thank\s+you)(?:\s+(?:so\s+much|very\s+much|again|anyway))?|please|appreciate\s+it)$/i;
const EXPLICIT_DECLINE_RULES = [
  {
    disposition: 'declined_competitor', declineReason: 'Went with competitor',
    re: /^(?:(?:we|i)(?:\s+have|'ve)?\s+(?:decided\s+to\s+go|went|are\s+going|'re\s+going|am\s+going|'m\s+going|chose|chosen|picked|signed|hired|stayed)\s+with\s+(?:another|a\s+different|other)\s+(?:company|provider|pest\s+control\s+company|lawn\s+care\s+company|service|vendor|contractor)|(?:(?:we|i)(?:\s+will|'ll|\s+are\s+going\s+to|\s+am\s+going\s+to)?\s+)?(?:will|going\s+to)\s+find\s+another\s+(?:company|provider|service)|(?:we|i)\s+(?:hired\s+someone\s+else|went\s+elsewhere))$/i,
  },
  {
    disposition: 'declined_by_customer', declineReason: 'Customer declined by email',
    re: /^(?:(?:please\s+)?(?:close|cancel)(?:\s+out)?\s+(?:my|this|the)\s+(?:estimate|quote)(?:\s+out)?|please\s+close\s+(?:it|this)(?:\s+out)?|(?:(?:we\s+are|we're|i\s+am|i'm)\s+)?not\s+interested|(?:we|i)\s+no\s+longer\s+(?:need|want)(?:\s+(?:this|it|the\s+(?:service|estimate|quote)))?|(?:we|i)(?:\s+have|'ve)?\s+decided\s+(?:not\s+to|against)\s+(?:move\s+forward|proceed|go\s+ahead|do\s+this)(?:\s+(?:at\s+this\s+time|right\s+now))?|(?:we(?:'ll|\s+will)|i(?:'ll|\s+will|'m\s+going\s+to|\s+am\s+going\s+to))\s+pass(?:\s+(?:on\s+(?:this|the\s+(?:estimate|quote)|it)|for\s+now|at\s+this\s+time))?|(?:we|i)\s+decline(?:\s+(?:the|this|my)\s+(?:estimate|quote))?)$/i,
  },
];
const NO_HOLD_ONLY_RE = /^(?:stop|stopall|unsubscribe|cancel|end|quit)[\s.!]*$|^(?:way\s+)?too\s+(?:expensive|much|high|pricey)[\s.!]*$/i;
const VETO_CLASSIFIER_CATEGORIES = new Set(['scheduling', 'complaint']);

function stripBlockquotes(html) {
  const re = /<\s*(\/?)\s*blockquote\b[^>]*>/gi;
  let out = '', depth = 0, last = 0;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (depth === 0) out += html.slice(last, m.index);
    depth = m[1] ? Math.max(0, depth - 1) : depth + 1;
    last = re.lastIndex;
  }
  return depth === 0 ? out + html.slice(last) : out;
}
const stripHtmlToText = (html) => stripBlockquotes(String(html || '').replace(/<(?:style|script)[\s\S]*?<\/(?:style|script)>/gi, ' ').replace(/<div\b[^>]*(?:class=["'][^"']*(?:gmail_quote|yahoo_quoted|OutlookMessageHeader|moz-cite-prefix)[^"']*["']|id=["'](?:appendonsend|divRplyFwdMsg)["'])[\s\S]*$/i, ' ')).replace(/<br\s*\/?>|<\/(?:p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"');
const normalizePunctuation = (t) => String(t || '').replace(/[\u2018\u2019\u2032]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/[\u034F\u200B-\u200F\u00AD\uFEFF]+/g, '').replace(/\u00A0/g, ' ');
const normalizeReplySubject = (s) => normalizePunctuation(s).replace(/\s+/g, ' ').trim();
function extractSenderProse(rawText, rawHtml = '') {
  const source = String(rawText || '').trim().length > 0 ? String(rawText) : stripHtmlToText(rawHtml);
  const kept = [];
  for (const line of normalizePunctuation(source).replace(/\r/g, '').split('\n')) {
    if (/^\s*>/.test(line)) continue;
    if (QUOTE_BOUNDARY_RE.test(line) || DEVICE_FOOTER_RE.test(line)) break;
    kept.push(line);
  }
  return kept.join('\n').replace(/\s+/g, ' ').trim();
}
function isBreakupSubjectReply(inboundSubject, sentBreakupSubject) {
  const inbound = normalizeReplySubject(inboundSubject);
  const sent = normalizeReplySubject(sentBreakupSubject);
  if (!inbound || !sent || /^(?:fwd?|fw)\s*:/i.test(inbound)) return false;
  const stripped = inbound.replace(/^(?:re\s*:\s*)+/i, '').trim();
  return stripped.length > 0 && stripped.toLowerCase() === sent.toLowerCase();
}
function stripEdgeCourtesies(sentence) {
  let s = sentence.trim();
  for (let i = 0; i < 3; i += 1) {
    const next = s.replace(LEADING_COURTESY_RE, '').replace(TRAILING_COURTESY_RE, '').trim();
    if (next === s) break;
    s = next;
  }
  return s;
}
function matchWholeReplyDecline(prose, allowNoHoldSentence) {
  const sentences = prose.split(/[.!;\n]+/).map((s) => s.trim()).filter(Boolean);
  if (!sentences.length) return null;
  let matched = null;
  for (const sentence of sentences) {
    if (COURTESY_SENTENCE_RE.test(sentence)) continue;
    if (allowNoHoldSentence && NO_HOLD_ONLY_RE.test(sentence)) continue;
    const core = stripEdgeCourtesies(sentence);
    const rule = core && EXPLICIT_DECLINE_RULES.find((r) => r.re.test(core));
    if (!rule) return null;
    if (!matched) matched = rule;
  }
  return matched;
}
function checkAutoCloseGuards(o) {
  const hit = [[!o.authOk, 'none', 'unauthenticated_email'], [!o.isBreakupReply, 'no_hold', 'not_breakup_email_reply'], [o.wordCount > MAX_AUTO_CLOSE_WORDS, 'no_hold', 'reply_too_long'], [o.openCount !== 1, 'no_hold', 'ambiguous_open_estimate_count'], [o.hasDeposit, 'no_hold', 'has_active_deposit'], [o.isCommercial, 'no_hold', 'commercial_estimate'], [o.hasActiveRecurring, 'no_hold', 'active_recurring_customer'], [o.sharedEmailCustCount !== 1, 'no_hold', 'shared_or_unmatched_email'], [o.hasFutureVisit, 'no_hold', 'has_future_visit']].find(([failed]) => failed);
  return hit ? { action: hit[1], reason: hit[2] } : null;
}
function hasTextVeto(prose, classifierCategory) {
  if (WAVES_TEMPLATE_LEAK_RE.test(prose)) return 'template_leak_detected';
  if (VETO_CLASSIFIER_CATEGORIES.has(String(classifierCategory || '').toLowerCase())) return 'classifier_veto';
  return VETO_PATTERNS.some((pattern) => pattern.test(prose)) ? 'veto_token_present' : null;
}
function classifyEstimateReplyDecline(rawOpts) {
  const opts = rawOpts || {};
  const channel = opts.channel || 'email';
  const none = (reason) => ({ action: 'none', disposition: null, declineReason: null, reason, wordCount: 0 });
  if (opts.autoSubmitted || AUTO_REPLY_SUBJECT_RE.test(normalizeReplySubject(opts.subject))) return none('auto_submitted');
  const prose = extractSenderProse(opts.bodyText || '', opts.bodyHtml || '');
  if (!prose) return none('empty_prose');
  const wordCount = prose.split(/\s+/).filter(Boolean).length;
  if (NO_HOLD_ONLY_RE.test(prose)) return { action: 'no_hold', disposition: null, declineReason: null, reason: 'stop_or_bare_price_objection', wordCount };
  const veto = hasTextVeto(prose, opts.classifierCategory);
  if (veto) return none(veto);
  const matched = matchWholeReplyDecline(prose, channel !== 'email');
  if (!matched) return none('no_decline_match');
  if (channel !== 'email') return { action: 'no_hold', disposition: matched.disposition, declineReason: matched.declineReason, reason: 'sms_no_hold_only', wordCount };
  const guardFailure = checkAutoCloseGuards({ ...opts, wordCount });
  if (guardFailure) {
    const keepDisp = guardFailure.action === 'no_hold';
    return { action: guardFailure.action, disposition: keepDisp ? matched.disposition : null, declineReason: keepDisp ? matched.declineReason : null, reason: guardFailure.reason, wordCount };
  }
  return { action: 'close', disposition: matched.disposition, declineReason: matched.declineReason, reason: 'unambiguous_breakup_decline', wordCount };
}
function isDeclineOrNoHoldReply({ channel, bodyText = '', bodyHtml = '', subject = '', classifierCategory = null } = {}) {
  const verdict = classifyEstimateReplyDecline({ channel, bodyText, bodyHtml, subject, classifierCategory, authOk: channel === 'email' });
  return verdict.action === 'no_hold' || verdict.action === 'close';
}

module.exports = { MAX_AUTO_CLOSE_WORDS, extractSenderProse, normalizeReplySubject, isBreakupSubjectReply, classifyEstimateReplyDecline, isDeclineOrNoHoldReply };
