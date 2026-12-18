'use strict';

// Deterministic $0 guard for SMS AI drafts (owner 2026-12-14): blocks invented street addresses,
// wait/re-entry timeframes, calendar dates, dollar figures, and unowned teammate promises.

const STREET_ADDR_RE = /\b(\d{2,6})\s+([A-Za-z0-9]{2,}(?:\s+[A-Za-z0-9]{1,}){0,3})\s+(St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Cir|Circle|Way|Pl|Place|Pkwy|Parkway|Trl|Trail|Ter|Terrace)\b/gi;
const NUM_TOK = '(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten)';
const RANGE_TOK = `(${NUM_TOK})(?:\\s*(?:-|–|to)\\s*(${NUM_TOK}))?`;
const WAIT_WINDOW_RE = new RegExp(`\\b(?:wait|stay\\s+(?:off|out|away)|keep\\s+(?:pets?|kids?|children|everyone)\\s+(?:off|out|away)|hold\\s+off(?:\\s+on\\s+(?:cleaning|mowing|watering))?)\\s+(?:for\\s+)?(?:at\\s+least\\s+)?${RANGE_TOK}\\s+(days?|hours?|hrs?|mins?|minutes?)\\b`, 'gi');
const AFTER_WINDOW_RE = new RegExp(`\\b(?:clean(?:ing)?|mop(?:ping)?|mow(?:ing)?|water(?:ing)?|re-?enter|go\\s+back\\s+(?:out|in|on)|let\\s+(?:pets?|kids?|dogs?|cats?)\\s+(?:out|back))\\b[^.\\n]{0,35}?\\bafter\\s+(?:at\\s+least\\s+)?${RANGE_TOK}\\s+(days?|hours?|hrs?|mins?|minutes?)\\b`, 'gi');
const MONTH_DAY_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}))?\b/gi;
const NUMERIC_DATE_RE = /(?<![\d/$])(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])(?:\/(20\d{2}|\d{2}))?(?!\d|\/)/g;
const ISO_DATE_RE = /\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g;
const DOLLAR_RE = /\$\s*(\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?)/g;
const TEAMMATE_SUBJECT_SRC = '(?:a\\s+(?:teammate|team\\s+member|person|member\\s+of\\s+(?:the|our)\\s+(?:[a-z]+\\s+)?team)|someone|somebody|(?:the|our)\\s+(?:[a-z]+\\s+)?(?:office|team)|dispatch|staff)';
const TEAMMATE_PROMISE_RE = new RegExp(`\\b${TEAMMATE_SUBJECT_SRC}\\b[^.?!]{0,30}?(?:(?:\\b(?:will|is\\s+going\\s+to|are\\s+going\\s+to|gonna)|['’]ll)\\s+(?:(?:also|soon|gladly|be)\\s+)*(?:text|re-?send|send|email|call|check|confirm|cancel|add|move|book|rebook|reschedule|schedule|set\\s+up|work\\s+out|follow\\s+up|reach\\s+out|get\\s+back)\\w*|(?:\\b(?:is|are)|['’](?:s|re))\\s+(?:(?:also|currently|now|just|already|gladly)\\s+)*(?:texting|re-?sending|sending|emailing|calling|checking|confirming|cancell?ing|adding|moving|booking|rebooking|rescheduling|scheduling|setting\\s+up|working\\s+on|following\\s+up|reaching\\s+out|getting\\s+back|looking\\s+into|updating)\\b)`, 'i');
const DELEGATED_TEAMMATE_RE = new RegExp(`\\b(?:(?:i|we)(?:['’](?:ll|m|re|ve)|\\s+(?:will|am|are|can|have))?|let\\s+(?:me|us))\\s+(?:(?:be|also|gladly|going\\s+to|gonna)\\s+)*(?:have|having|get|getting|ask|asking)\\s+${TEAMMATE_SUBJECT_SRC}\\b[^.?!]{0,25}?\\b(?:to\\s+)?(?:text|re-?send|send|email|call|check|confirm|cancel|add|move|book|rebook|reschedule|schedule|set\\s+up|follow\\s+up|reach\\s+out|get\\s+back)\\w*`, 'i');
const PASSIVE_SEND_OBJECT = '(?:link|text|email|e-mail|report|quote|proposal|photos?|pictures?|estimate|invoice|booking page)';
const PASSIVE_SEND_OBJECT_G_RE = new RegExp(`\\b${PASSIVE_SEND_OBJECT}s?\\b`, 'gi');
const PASSIVE_FUTURE_SEND_RE = new RegExp(`\\b(?:you(?:['’]ll|\\s+(?:will|should|shall)|(?:['’]re|\\s+are)\\s+(?:going\\s+to|gonna)|\\s+can\\s+expect\\s+to)\\s+(?:get|receive|be\\s+(?:re-?sent|sent|texted|emailed))|watch\\s+for|expect)\\s+(?:(?:a|an|the|your|our|their|that|this|another)\\s+)?(?:(?!(?:and|or|but|so|if|when|while|then|to|us|me|back|anytime)\\b)[a-z0-9'-]+\\s+){0,3}${PASSIVE_SEND_OBJECT}s?(?!\\s+(?:us|me|back|anytime)\\b)\\b`, 'i');
const EXPLICIT_DELIVERY_PRED = '(?:being\\s+(?:re-?sent|sent|texted|emailed)|on\\s+(?:its|the|their|your)\\s+way|coming\\s+(?:your\\s+way|shortly|soon|right\\s+over|now|today|over|to\\s+you|in\\s+a\\s+(?:separate\\s+)?(?:text|message|sms|email|e-mail|moment|minute|few\\s+minutes|sec(?:ond)?)|(?:by|via)\\s+(?:text|sms|email|e-mail))|headed\\s+your\\s+way|going\\s+out)';
const PASSIVE_DELIVERY_PRED = `(?:${EXPLICIT_DELIVERY_PRED}|arriving\\b|coming\\b(?!\\s+(?:in(?:to|side)?|out(?:side)?|from|through|back|up|down|around|near|by|on|at|to\\s+(?:treat|service|spray|inspect|check|do|fix))\\b)|(?:re-?sent|sent|texted|emailed)\\s+(?:now|right\\s+now|right\\s+away|over|shortly|soon|today))`;
const CLAIMED_SEND_RES = [
  new RegExp(
    `(?<!\\b(?:we|i|you|they|please|to|just)\\s+)\\b(${PASSIVE_SEND_OBJECT}s?)(?!\\s+(?:us|me|back|here|anytime)\\b)`
    + `(?:['’](?:s|re)\\s+(?:(?:also|already|just|now|currently|still)\\s+)?${PASSIVE_DELIVERY_PRED}`
    + `|\\b(?:(?!(?:\\b(?:where|${PASSIVE_SEND_OBJECT}s?)\\b)).){0,80}?`
    + `(?<!\\b(?:we|i|you|they|he|she)\\s+)`
    + `(?<!(?:[,;—–]|\\b(?:and|so|but|when|if|while|that)\\b)\\s*(?:(?:the|our|your|a)\\s+)?tech(?:nician)?s?\\s+)`
    + `(?:\\b(?:is|are|(?:will|should|shall)\\s+be)\\s+(?:(?:also|already|just|now|currently|still)\\s+)?${PASSIVE_DELIVERY_PRED}|\\b(?:will|should|shall)\\s+(?:be\\s+(?:re-?sent|sent|texted|emailed)|arrive|come)\\b|(?:(?<!\\b(?:is|are|was|were|be|been|being|will|would|could|should|may|might)\\s+)\\b${EXPLICIT_DELIVERY_PRED})))`,
    'gi',
  ),
  new RegExp(`\\b(?:i['’]m|i\\s+am|we['’]re|we\\s+are|i['’]ll|i\\s+will|we['’]ll|we\\s+will|let\\s+me)\\s+(?:(?:be|going\\s+to|gonna|also|soon|just|now|gladly|happily|right\\s+away)\\s+){0,2}(?:re-?sending|re-?send|sending|send|texting|text|emailing|email)\\b(?:.{0,80}?\\b${PASSIVE_SEND_OBJECT}s?\\b|\\s+(?:(?:you|them)\\s+)?(?:it|one)\\b(?:\\s+(?:over|out|now|right\\s+now|right\\s+away|shortly|soon|today))?)`, 'gi'),
  new RegExp(`\\b(?:i['’]m|i\\s+am|we['’]re|we\\s+are|i['’]ll|i\\s+will|we['’]ll|we\\s+will|let\\s+(?:me|us))\\s+(?:(?:be|going\\s+to|gonna|also|soon|just|now|gladly)\\s+){0,2}(?:have|having|get|getting)\\s+(?:a|an|the|your|our|that|this)\\b.{0,40}?\\b${PASSIVE_SEND_OBJECT}s?\\b.{0,20}?\\b(?:re-?sent|sent|texted|emailed)\\b`, 'gi'),
  new RegExp(`(?:^|[.!?\\n]\\s*)(?:re-?sending|sending|texting|emailing)\\b.{0,60}?\\b${PASSIVE_SEND_OBJECT}s?\\b`, 'gi'),
];
const DELIVERED_URL_SRC = '(?:https?:\\/\\/\\S+\\/\\S+|\\b(?:[a-z0-9-]+\\.)+(?:com|net|org)\\/\\S+|\\/l\\/\\w+)';
const DIRECT_FOLLOWING_URL_RE = new RegExp(`^(?:\\s+(?:to\\s+you|right\\s+now|right\\s+here|right\\s+over|here|now|over|below|at)){0,3}\\s*(?:[:\\-–—(]\\s*)?${DELIVERED_URL_SRC}`, 'i');
const LINK_HANDOFF_RE = /\b(?:text|send)\b[^.?!]{0,55}\b(?:pay(?:ment)?|re-?service|booking)\s+link\b|\blink\s+to\s+(?:book|pay)\b/i;
const SENSITIVE_PAYMENT_ITEM_SRC = '(?:(?:full\\s+)?(?:credit\\s+|debit\\s+)?card\\s*(?:numbers?\\b|#|no\\.?\\b|num\\.?\\b)|(?:bank\\s+)?routing(?:\\s+(?:and|&|\\/)\\s+(?:account|acct\\.?))?\\s*(?:numbers?\\b|#|no\\.?\\b|num\\.?\\b)|(?:bank\\s+)?(?:account|acct\\.?)\\s*(?:numbers?\\b|#|no\\.?\\b|num\\.?\\b)|bank\\s+(?:details|info(?:rmation)?|log-?in|credentials?|passwords?)\\b|online\\s+banking\\s+(?:log-?in|credentials?|passwords?)\\b|(?:cvv2?|cvc|security\\s+codes?|(?:stripe\\s+|bank\\s+|micro-?deposit\\s+)?verification\\s+codes?|sm\\s+codes?|(?:small\\s+|test\\s+|micro-?deposit\\s+)?deposit\\s+amounts?|micro-?deposits?(?:\\s+(?:amounts?|codes?))?)\\b)';
const SENSITIVE_PAYMENT_ITEM_RE = new RegExp(`\\b${SENSITIVE_PAYMENT_ITEM_SRC}`, 'i');
const EXPLICIT_PAYMENT_PAGE_RE = /\b(?:on\s+(?:the|your)\s+payment\s+page|(?:open|use|follow|check)\s+stripe['’]s\s+verification\s+email|stripe['’]s\s+verification\s+email|through\s+(?:the|your)\s+(?:pay(?:ment)?\s+link|portal)|on\s+portal\.wavespestcontrol\.com)\b/i;
const CANONICAL_DECLINE_DIAGNOSIS_RE = /\b(?:the\s+)?(?:card\s+number|security\s+code(?:\s+on\s+the\s+card)?)\s+(?:didn['’]t|did\s+not)\s+match\b/i;
const DECLINE_SOLICIT_CUE_RE = /\b(?:what(?:'s|’s|\s+is|\s+are)|enter|confirm|drop|pass|write|forward)\b/i;
const ILLICIT_COLLECTION_CUE_RE = /\b(?:text|send|reply|sms|message|email\s+(?:me|us|back|over|your|the)|share|give\s+(?:me|us|your|the)|provide\s+(?:me|us|your|the)|tell\s+(?:me|us)|read\s+(?:me|us)|here|in\s+this\s+(?:text|thread|chat|reply|message)|by\s+(?:text|sms|phone))\b/i;
const ANY_SECTION_HDR_RE = /^[A-Z][A-Z0-9 /&-]{2,}(?:\s*\([^)]*\))?\s*:/;
const TRUSTED_WAIT_HDR_RE = /^(?:label facts|product label|prep guide|company facts|post-?treatment|watering|dry time|re-?entry)(?:\s*\([^)]*\))?\s*:/i;
const UNTRUSTED_LINE_RE = /^(?:customer|inbound|client|caller|from customer)\s*:/i;
const WAIT_ACTIVITIES = Object.freeze([
  ['cleaning', /\b(?:clean(?:ing)?|mop(?:ping)?|sweep(?:ing)?|vacuum(?:ing)?|wash(?:ing)?)\b/i],
  ['mowing', /\b(?:mow(?:ing)?|cut(?:ting)?\s+(?:the\s+)?(?:grass|lawn))\b/i],
  ['watering', /\b(?:water(?:ing)?|irrigat\w*|sprinkler)\b/i],
  ['reentry', /\b(?:re-?entry|stay\s+(?:off|out|away)|keep\b[^.\n]{0,30}\b(?:off|out|away)|pets?|kids?|children|people|everyone|dry(?:ing)?)\b/i],
]);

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

function trustedWaitLines(factsRaw) {
  const out = [];
  let inTrustedSection = false;
  for (const rawLine of String(factsRaw || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:RECENT SMS THREAD|LATEST CALL TRANSCRIPT|RECENT PHONE CALLS)\b/.test(line)) break;
    if (TRUSTED_WAIT_HDR_RE.test(line)) inTrustedSection = true;
    else if (ANY_SECTION_HDR_RE.test(line)) inTrustedSection = false;
    if (inTrustedSection && !UNTRUSTED_LINE_RE.test(line)) out.push(line.toLowerCase());
  }
  return out;
}

function waitActivityFor(text) {
  return WAIT_ACTIVITIES.find(([, re]) => re.test(text))?.[0] || null;
}

function qtyAlternation(raw) {
  const lo = raw.toLowerCase();
  const digit = NUMBER_WORDS[lo] || lo;
  return lo === digit ? lo : `(?:${lo}|${digit})`;
}

function ungroundedWaitWindows(reply, factsRaw) {
  const hits = [];
  const safeLines = trustedWaitLines(factsRaw);
  const replyText = String(reply || '');
  const matches = [...replyText.matchAll(WAIT_WINDOW_RE), ...replyText.matchAll(AFTER_WINDOW_RE)];
  for (const m of matches) {
    const qtyPattern = m[2] ? `${qtyAlternation(m[1])}\\s*(?:-|–|to)\\s*${qtyAlternation(m[2])}` : qtyAlternation(m[1]);
    const unitStem = m[3].toLowerCase().replace(/s$/, '');
    const unitPattern = unitStem === 'hr' || unitStem === 'hour' ? '(?:hours?|hrs?)' : (unitStem === 'min' || unitStem === 'minute' ? '(?:mins?|minutes?)' : 'days?');
    const groundedRe = new RegExp(`\\b${qtyPattern}\\s+${unitPattern}\\b`, 'i');
    const clause = replyText.slice(Math.max(0, m.index - 40), Math.min(replyText.length, m.index + m[0].length + 40));
    const activity = waitActivityFor(clause);
    const activityRe = activity ? WAIT_ACTIVITIES.find(([k]) => k === activity)?.[1] : null;
    if (!safeLines.some((line) => groundedRe.test(line) && (!activityRe || activityRe.test(line)))) hits.push(m[0]);
  }
  return hits;
}

function normalizeYear(raw) {
  if (!raw) return null;
  return raw.length === 2 ? 2000 + Number(raw) : Number(raw);
}

function dateAppearsInSource(monthNum, dayNum, yearNum, sourceLower) {
  const mm = String(monthNum).padStart(2, '0');
  const dd = String(dayNum).padStart(2, '0');
  const monthKey = Object.keys(MONTH_NUMS).find((k) => MONTH_NUMS[k] === monthNum);
  if (yearNum) {
    const yy = String(yearNum).slice(-2);
    if (new RegExp(`\\b${yearNum}-${mm}-${dd}\\b`).test(sourceLower)) return true;
    if (new RegExp(`(?<!\\d)0?${monthNum}\\/0?${dayNum}\\/(?:${yearNum}|${yy})(?!\\d)`).test(sourceLower)) return true;
    return Boolean(monthKey && new RegExp(`\\b${monthKey}[a-z]*\\.?\\s+0?${dayNum}(?:st|nd|rd|th)?,?\\s+${yearNum}\\b`, 'i').test(sourceLower));
  }
  if (new RegExp(`\\b\\d{4}-${mm}-${dd}\\b`).test(sourceLower)) return true;
  if (new RegExp(`(?<!\\d)0?${monthNum}\\/0?${dayNum}(?!\\d)`).test(sourceLower)) return true;
  return Boolean(monthKey && new RegExp(`\\b${monthKey}[a-z]*\\.?\\s+0?${dayNum}(?:st|nd|rd|th)?\\b`, 'i').test(sourceLower));
}

function ungroundedCalendarDates(reply, sourceLower) {
  const hits = [];
  const text = String(reply || '');
  for (const m of text.matchAll(MONTH_DAY_RE)) {
    const monthNum = MONTH_NUMS[m[1].toLowerCase().slice(0, 3)];
    const dayNum = Number(m[2]);
    if (monthNum && dayNum >= 1 && dayNum <= 31 && !dateAppearsInSource(monthNum, dayNum, normalizeYear(m[3]), sourceLower)) hits.push(m[0]);
  }
  for (const m of text.matchAll(NUMERIC_DATE_RE)) {
    const monthNum = Number(m[1]);
    const dayNum = Number(m[2]);
    if (!dateAppearsInSource(monthNum, dayNum, normalizeYear(m[3]), sourceLower)) hits.push(m[0]);
  }
  for (const m of text.matchAll(ISO_DATE_RE)) {
    if (!dateAppearsInSource(Number(m[2]), Number(m[3]), Number(m[1]), sourceLower)) hits.push(m[0]);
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

function factsHavePositiveReservice(factsLower) {
  const lines = String(factsLower || '').split(/\r?\n/).filter((l) => /free\s+re-?service/i.test(l));
  return lines.some((l) => !/\b(?:not\s+eligible|ineligible|not\s+covered|none|no\s+free\s+re-?service)\b/i.test(l));
}

function factsAllowLinkHandoff(factsLower, sentence, intendedActions = null) {
  if (!LINK_HANDOFF_RE.test(sentence)) return false;
  if (/\bre-?service|booking\b/i.test(sentence) && factsHavePositiveReservice(factsLower)) return true;
  if (/\bpay(?:ment)?\s+link\b/i.test(sentence)) {
    const hasAction = !Array.isArray(intendedActions) || intendedActions.some((a) => a?.type === 'send_payment_link');
    const hasOpenBalance = /\b(?:past\s+due|unpaid\s+invoice|open\s+invoice|balance(?:\s+due)?\s*[:$]?\s*\$?\s*[1-9])\b/i.test(factsLower);
    return hasAction && hasOpenBalance;
  }
  return false;
}

function claimCarriesDeliveredUrl(sentence, match, checkCoordinatedObjects = false) {
  const afterMatch = sentence.slice(match.index + match[0].length);
  if (checkCoordinatedObjects) {
    if (!DIRECT_FOLLOWING_URL_RE.test(afterMatch)) return false;
    const afterFirstUrl = afterMatch.replace(DIRECT_FOLLOWING_URL_RE, '');
    const coordTail = afterFirstUrl.split(/[,;—–]|\b(?:if|when|while|so|but|please|feel\s+free)\b/i)[0];
    return [...coordTail.matchAll(PASSIVE_SEND_OBJECT_G_RE)]
      .filter((obj) => !/^\s+(?:us|me|back|anytime)\b/i.test(coordTail.slice(obj.index + obj[0].length)))
      .every((obj) => DIRECT_FOLLOWING_URL_RE.test(coordTail.slice(obj.index + obj[0].length)));
  }
  if (DIRECT_FOLLOWING_URL_RE.test(afterMatch)) return true;
  return Boolean(match[1] && DIRECT_FOLLOWING_URL_RE.test(sentence.slice(match.index + match[1].length)));
}

function sentenceHasUncarriedSendClaim(sentence) {
  if (PASSIVE_FUTURE_SEND_RE.test(sentence)) return true;
  return CLAIMED_SEND_RES.some((re, idx) => [...sentence.matchAll(re)].some((m) => !claimCarriesDeliveredUrl(sentence, m, idx > 0)));
}

function hasUncarriedSendClaim(reply) {
  return String(reply || '').split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean).some(sentenceHasUncarriedSendClaim);
}

function hasDelegatedTeammatePromise(reply) {
  return DELEGATED_TEAMMATE_RE.test(String(reply || ''));
}

function hasUnownedTeammatePromise(reply, factsLower, allowTeammateLinkHandoff, intendedActions = null) {
  // Split on sentence boundaries while keeping domains and coordinated objects intact.
  const sentences = String(reply || '').split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  return sentences.some((s) => (
    ((TEAMMATE_PROMISE_RE.test(s) || DELEGATED_TEAMMATE_RE.test(s)) && !(allowTeammateLinkHandoff && factsAllowLinkHandoff(factsLower, s, intendedActions)))
    || (!allowTeammateLinkHandoff && sentenceHasUncarriedSendClaim(s))
  ));
}

function isAllowedCredentialMention(sentence) {
  if (ILLICIT_COLLECTION_CUE_RE.test(sentence)) return false;
  if (EXPLICIT_PAYMENT_PAGE_RE.test(sentence)) return true;
  return CANONICAL_DECLINE_DIAGNOSIS_RE.test(sentence) && !DECLINE_SOLICIT_CUE_RE.test(sentence);
}

function solicitsSensitivePaymentDetails(reply) {
  const text = String(reply || '');
  if (!SENSITIVE_PAYMENT_ITEM_RE.test(text)) return false;
  return text.split(/[.!?\n]+/).some((sentence) => SENSITIVE_PAYMENT_ITEM_RE.test(sentence) && !isAllowedCredentialMention(sentence));
}

function collectFactViolations(text, factsRaw, sourceLower, checkDollars) {
  const checks = [
    ['ungrounded_street_address', ungroundedStreetAddresses(text, sourceLower), 'the reply states a street address not found in FACTS or the customer message'],
    ['ungrounded_wait_window', ungroundedWaitWindows(text, factsRaw), 'the reply invents a wait/re-entry timeframe not found in trusted FACTS instructions'],
    ['ungrounded_calendar_date', ungroundedCalendarDates(text, sourceLower), 'the reply names a calendar date not found in FACTS or the customer message'],
    ...(checkDollars ? [['ungrounded_dollar_amount', ungroundedDollarAmounts(text, sourceLower), 'the reply quotes a dollar amount not found in FACTS or the customer message']] : []),
  ];
  return checks.filter(([, hits]) => hits.length > 0).map(([code, , message]) => ({ code, message }));
}

function validateGroundedSmsDraft({ reply, factsBlock = '', inboundMessage = '', allowTeammateLinkHandoff = false, intendedActions = null, checkFacts = true, checkDollars = true } = {}) {
  const text = String(reply || '').trim();
  if (!text) return { ok: true, violations: [], codes: [] };
  const factsLower = String(factsBlock || '').toLowerCase();
  const hits = [];
  if (hasUnownedTeammatePromise(text, factsLower, allowTeammateLinkHandoff, intendedActions)) {
    hits.push({ code: 'unowned_teammate_promise', message: 'the reply promises that a teammate or the office will text, send, check, or follow up without a link or grounded handoff — remove the promise or return ABSTAIN' });
  }
  if (solicitsSensitivePaymentDetails(text)) {
    hits.push({ code: 'sensitive_payment_solicitation', message: 'the reply asks the customer to text, share, or send card numbers, bank routing/account numbers, or verification codes — never collect those by SMS; direct them to the payment page or Stripe verification email only' });
  }
  if (checkFacts) hits.push(...collectFactViolations(text, factsBlock, groundedText(factsBlock, inboundMessage), checkDollars));
  return { ok: hits.length === 0, violations: hits.map((h) => h.message), codes: hits.map((h) => h.code) };
}

module.exports = { validateGroundedSmsDraft, ungroundedStreetAddresses, ungroundedWaitWindows, ungroundedCalendarDates, ungroundedDollarAmounts, hasDelegatedTeammatePromise, hasUncarriedSendClaim, hasUnownedTeammatePromise, solicitsSensitivePaymentDetails };
