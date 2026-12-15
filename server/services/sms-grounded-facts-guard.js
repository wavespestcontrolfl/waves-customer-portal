'use strict';

// Deterministic $0 guard for SMS AI drafts (owner 2026-12-14): blocks invented street addresses,
// wait/re-entry timeframes, calendar dates, dollar figures, and unowned teammate promises.

const STREET_ADDR_RE = /\b(\d{2,6})\s+([A-Za-z0-9]{2,}(?:\s+[A-Za-z0-9]{1,}){0,3})\s+(St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Cir|Circle|Way|Pl|Place|Pkwy|Parkway|Trl|Trail|Ter|Terrace)\b/gi;
const WAIT_WINDOW_RE = /\b(?:wait|stay\s+(?:off|out|away)|keep\s+(?:pets?|kids?|children|everyone)\s+(?:off|out|away)|hold\s+off(?:\s+on\s+(?:cleaning|mowing|watering))?)\s+(?:for\s+)?(?:at\s+least\s+)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(days?|hours?|hrs?|mins?|minutes?)\b/gi;
const WAIT_CONTEXT_RE = /\b(?:wait|dry(?:ing)?|re-?entry|stay\s+(?:off|out|away)|keep\b[^.\n]{0,30}\b(?:off|out|away)|hold\s+off|clean(?:ing)?|mop(?:ping)?|mow(?:ing)?|water(?:ing)?|irrigat\w*|pets?|kids?|children|label|prep|after\s+(?:treatment|service|spray|application))\b/i;
const MONTH_DAY_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi;
const DOLLAR_RE = /\$\s*(\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?)/g;
const CARRIES_URL_RE = /https?:\/\/|\b[a-z0-9-]+\.(?:com|net|org)\b|\/l\/\w+/i;
const TEAMMATE_PROMISE_RE = /\b(?:a\s+(?:teammate|team\s+member|person)|someone|somebody|(?:the|our)\s+(?:office|team)|dispatch|staff)\b[^.?!]{0,30}?\b(?:will|['’]ll|is\s+going\s+to|are\s+going\s+to|gonna)\s+(?:be\s+)?(?:text|send|email|call|check|confirm|cancel|add|move|set\s+up|work\s+out|follow\s+up|reach\s+out|get\s+back)\w*/i;
const LINK_HANDOFF_RE = /\b(?:text|send)\b[^.?!]{0,55}\b(?:pay(?:ment)?|re-?service|booking)\s+link\b|\blink\s+to\s+(?:book|pay)\b/i;

const MONTH_NUMS = Object.freeze({ jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 });
const NUMBER_WORDS = Object.freeze({ one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10' });
const SUFFIX_CANON = Object.freeze({ st: 'st', street: 'st', ave: 'ave', avenue: 'ave', rd: 'rd', road: 'rd', blvd: 'blvd', boulevard: 'blvd', dr: 'dr', drive: 'dr', ln: 'ln', lane: 'ln', ct: 'ct', court: 'ct', cir: 'cir', circle: 'cir', way: 'way', pl: 'pl', place: 'pl', pkwy: 'pkwy', parkway: 'pkwy', trl: 'trl', trail: 'trl', ter: 'ter', terrace: 'ter' });

function normalizeAmount(raw) {
  const num = Number(String(raw || '').replace(/,/g, ''));
  return Number.isFinite(num) ? num.toFixed(2) : null;
}

function groundedText(factsBlock, inboundMessage) {
  return `${String(factsBlock || '')}\n${String(inboundMessage || '')}`.toLowerCase();
}

function normalizeStreetAddress(num, streetWords, suffix) {
  const words = String(streetWords || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const canonSuffix = SUFFIX_CANON[String(suffix || '').toLowerCase()] || String(suffix || '').toLowerCase();
  return `${String(num || '').toLowerCase()} ${words.join(' ')} ${canonSuffix}`;
}

function ungroundedStreetAddresses(reply, sourceLower) {
  const allowed = new Set();
  for (const m of String(sourceLower || '').matchAll(STREET_ADDR_RE)) {
    allowed.add(normalizeStreetAddress(m[1], m[2], m[3]));
  }
  const hits = [];
  for (const m of String(reply || '').matchAll(STREET_ADDR_RE)) {
    if (!allowed.has(normalizeStreetAddress(m[1], m[2], m[3]))) hits.push(m[0]);
  }
  return hits;
}

function ungroundedWaitWindows(reply, factsLower) {
  const hits = [];
  const safeLines = String(factsLower || '').split(/\r?\n/).filter((line) => WAIT_CONTEXT_RE.test(line));
  for (const m of String(reply || '').matchAll(WAIT_WINDOW_RE)) {
    const rawQty = m[1].toLowerCase();
    const digitQty = NUMBER_WORDS[rawQty] || rawQty;
    const unitStem = m[2].toLowerCase().replace(/s$/, '');
    const qtyPattern = rawQty === digitQty ? rawQty : `(?:${rawQty}|${digitQty})`;
    const unitPattern = unitStem === 'hr' || unitStem === 'hour' ? '(?:hours?|hrs?)' : (unitStem === 'min' || unitStem === 'minute' ? '(?:mins?|minutes?)' : 'days?');
    const groundedRe = new RegExp(`\\b${qtyPattern}\\s+${unitPattern}\\b`, 'i');
    if (!safeLines.some((line) => groundedRe.test(line))) hits.push(m[0]);
  }
  return hits;
}

function dateAppearsInSource(monthNum, dayNum, sourceLower) {
  const mm = String(monthNum).padStart(2, '0');
  const dd = String(dayNum).padStart(2, '0');
  if (new RegExp(`\\b\\d{4}-${mm}-${dd}\\b`).test(sourceLower)) return true;
  if (new RegExp(`(?<!\\d)0?${monthNum}\\/0?${dayNum}(?!\\d)`).test(sourceLower)) return true;
  const monthKey = Object.keys(MONTH_NUMS).find((k) => MONTH_NUMS[k] === monthNum);
  return Boolean(monthKey && new RegExp(`\\b${monthKey}[a-z]*\\.?\\s+0?${dayNum}(?:st|nd|rd|th)?\\b`, 'i').test(sourceLower));
}

function ungroundedCalendarDates(reply, sourceLower) {
  const hits = [];
  for (const m of String(reply || '').matchAll(MONTH_DAY_RE)) {
    const monthNum = MONTH_NUMS[m[1].toLowerCase().slice(0, 3)];
    const dayNum = Number(m[2]);
    if (!monthNum || dayNum < 1 || dayNum > 31) continue;
    if (!dateAppearsInSource(monthNum, dayNum, sourceLower)) hits.push(m[0]);
  }
  return hits;
}

function ungroundedDollarAmounts(reply, sourceLower) {
  const sourceAmounts = new Set();
  for (const m of sourceLower.matchAll(DOLLAR_RE)) {
    const norm = normalizeAmount(m[1]);
    if (norm) sourceAmounts.add(norm);
  }
  const hits = [];
  for (const m of String(reply || '').matchAll(DOLLAR_RE)) {
    const norm = normalizeAmount(m[1]);
    if (norm && !sourceAmounts.has(norm)) hits.push(m[0]);
  }
  return hits;
}

function factsAllowLinkHandoff(factsLower, reply) {
  if (!LINK_HANDOFF_RE.test(reply)) return false;
  if (/\bre-?service|booking\b/i.test(reply) && /free\s+re-?service\b/i.test(factsLower)) return true;
  if (/\bpay(?:ment)?\s+link\b/i.test(reply) && /\bbalance\b|\binvoice\b|\bpayment\b|\bpast\s+due\b/i.test(factsLower)) return true;
  return false;
}

function hasUnownedTeammatePromise(reply, factsLower, allowTeammateLinkHandoff) {
  const text = String(reply || '');
  if (!TEAMMATE_PROMISE_RE.test(text) || CARRIES_URL_RE.test(text)) return false;
  if (allowTeammateLinkHandoff && factsAllowLinkHandoff(factsLower, text)) return false;
  return true;
}

function collectFactViolations(text, factsLower, sourceLower, checkDollars) {
  const checks = [
    ['ungrounded_street_address', ungroundedStreetAddresses(text, sourceLower), (h) => `the reply states a street address (${h}) not found in FACTS or the customer's message`],
    ['ungrounded_wait_window', ungroundedWaitWindows(text, factsLower), (h) => `the reply invents a wait/re-entry timeframe (${h}) not found in FACTS`],
    ['ungrounded_calendar_date', ungroundedCalendarDates(text, sourceLower), (h) => `the reply names a calendar date (${h}) not found in FACTS or the customer's message`],
    ...(checkDollars ? [['ungrounded_dollar_amount', ungroundedDollarAmounts(text, sourceLower), (h) => `the reply quotes a dollar amount (${h}) not found in FACTS or the customer's message`]] : []),
  ];
  return checks
    .filter(([, hits]) => hits.length > 0)
    .map(([code, hits, msg]) => ({ code, message: msg(hits[0]) }));
}

function validateGroundedSmsDraft({ reply, factsBlock = '', inboundMessage = '', allowTeammateLinkHandoff = false, checkFacts = true, checkDollars = true } = {}) {
  const text = String(reply || '').trim();
  if (!text) return { ok: true, violations: [], codes: [] };
  const factsLower = String(factsBlock || '').toLowerCase();
  const hits = [];
  if (hasUnownedTeammatePromise(text, factsLower, allowTeammateLinkHandoff)) {
    hits.push({ code: 'unowned_teammate_promise', message: 'the reply promises that a teammate or the office will text, send, check, or follow up without a link or grounded handoff — remove the promise or return ABSTAIN' });
  }
  if (checkFacts) hits.push(...collectFactViolations(text, factsLower, groundedText(factsBlock, inboundMessage), checkDollars));
  return { ok: hits.length === 0, violations: hits.map((h) => h.message), codes: hits.map((h) => h.code) };
}

module.exports = { validateGroundedSmsDraft, ungroundedStreetAddresses, ungroundedWaitWindows, ungroundedCalendarDates, ungroundedDollarAmounts, hasUnownedTeammatePromise };
