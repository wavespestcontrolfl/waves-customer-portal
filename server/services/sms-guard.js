/**
 * Pre-send SMS safety validator.
 *
 * Runs on every outbound SMS body in TwilioService.sendSMS. Rejects messages
 * that look like a template-rendering bug instead of quietly delivering them
 * to customers — e.g. "undefined" / "null" bodies from null customer fields,
 * unsubstituted Mustache variables, or a known blocked phrase.
 *
 *   validateOutbound(body, options?)  -> { ok: true } | { ok: false, reason }
 *
 * The validator is conservative — any miss degrades to sending. These are
 * belt-and-suspenders checks for patterns we know break trust with the
 * customer when they ship. When a message is rejected, the caller logs +
 * alerts Virginia instead of silently dropping the SMS.
 *
 * Note: a stale-month check (rejecting a month name >1 calendar month from
 * today) used to live here, motivated by a template that shipped "January"
 * in April. It produced too many false positives on legitimate forward- and
 * backward-looking copy, so it has been removed. The `options.messageType`
 * and `options.humanAuthored` flags are still accepted (callers continue to
 * pass them) but no longer gate any check.
 */

// Unsubstituted Mustache-style variables like `{first_name}`, `{date}`.
// Narrow pattern — only flag short lowercase-snake tokens so we don't false-
// trigger on real text containing a "{" (rare in SMS but possible).
const UNSUBBED_VAR_RE = /\{\s*[a-z][a-z0-9_]{0,40}\s*\}/;

// Literal strings that indicate a broken render.
const BROKEN_RENDER_SUBSTRINGS = [
  'undefined',
  '[object Object]',
  'NaN/NaN',
  'Invalid Date',
];

// A missing date prints as the computer's day zero: December 31, 1969 in Florida time, January 1, 1970 in UTC. Only that
// date is refused. "1970" by itself is also a street number, a gate code or part of an invoice number.
const DAY_ZERO_RE = /\b(?:dec(?:ember)?\.? (?:31(?:st)?,? )?1969|jan(?:uary)?\.? (?:0?1(?:st)?,? )?1970|12[/-]31[/-]1969|0?1[/-]0?1[/-]1970|1969-12-31|1970-01-01)(?!\d)/i;

// (Empty since 2026-07-30: the 'blocked-autopay-pre-charge-waveguard'
// stopgap is retired — autopay_pre_charge now renders a per-customer
// {autopay_label}, so "WaveGuard auto-pay" only ever reaches actual
// WaveGuard members and the phrase is legitimate again.)
const BLOCKED_OUTBOUND_PATTERNS = [];

function hasBrokenRender(body) {
  const lower = body.toLowerCase();
  for (const s of BROKEN_RENDER_SUBSTRINGS) {
    if (lower.includes(s.toLowerCase())) return s;
  }
  const dayZero = body.match(DAY_ZERO_RE);
  if (dayZero) return dayZero[0];
  // Standalone "null" word (not "nullify" / "annull") — tighter match than
  // a naive indexOf so we don't reject legit words containing "null".
  if (/\bnull\b/i.test(body)) return 'null';
  return null;
}

function findBlockedOutboundPattern(body) {
  for (const pattern of BLOCKED_OUTBOUND_PATTERNS) {
    if (pattern.re.test(body)) return pattern.reason;
  }
  return null;
}

function validateOutbound(body, options = {}) {
  if (typeof body !== 'string' || body.trim().length === 0) {
    return { ok: false, reason: 'empty-body' };
  }
  if (body.length > 1600) {
    return { ok: false, reason: 'body-too-long' };
  }

  const unsubbed = body.match(UNSUBBED_VAR_RE);
  if (unsubbed) {
    return { ok: false, reason: `unsubstituted-variable:${unsubbed[0]}` };
  }

  const broken = hasBrokenRender(body);
  if (broken) {
    return { ok: false, reason: `broken-render:${broken}` };
  }

  const blockedPattern = findBlockedOutboundPattern(body);
  if (blockedPattern) {
    return { ok: false, reason: blockedPattern };
  }

  return { ok: true };
}

module.exports = { validateOutbound, hasBrokenRender, findBlockedOutboundPattern };
