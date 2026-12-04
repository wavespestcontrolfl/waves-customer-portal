/**
 * Waves Front Desk V2 — Lean spoken prompt & deterministic post-call truth audit.
 *
 * Owner rulings (2026-12-03 "OK GO"):
 * - Keep normal Waves greeting (honors Nov 4 ruling: no unprompted AI opener).
 * - Preserves Spanish recording disclosure via relay-protocol.spanishWelcomeGreeting.
 * - If caller asks "Is this AI?", say yes immediately and offer a live office person.
 * - Never ask caller to spell email addresses by voice.
 * - Never invent a dollar price, appointment window/date, or booking/reschedule confirmation.
 * - Distinguish pending office-review requests from confirmed allowlist bookings.
 * - Never say "safe", "pet-safe", or "EPA-approved"; always "per application".
 */

const { agentName, defaultWelcomeGreeting, spanishWelcomeGreeting } = require('./relay-protocol');
const { customerCopyViolations } = require('../service-report/technician-report-copy');

const AI_DISCLOSURE_RESPONSE_OPEN =
  "Yes, I'm the Waves automated assistant — would you like me to connect you with a person in our office right now?";
const AI_DISCLOSURE_RESPONSE_CLOSED =
  "Yes, I'm the Waves automated assistant — the office is closed right now, or I can have a Waves team member call you back when we open.";

const UNSAFE_WORD_RE = /\b(?:safe|pet[-\s]?safe|kid[-\s]?safe|child[-\s]?safe|eco[-\s]?friendly|epa[-\s]?approved)\b/i;
const BOOKING_CLAIM_RE = /\b(?:(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:booked|confirmed|scheduled)|you(?:'re| are)\s+(?:booked|confirmed|scheduled)|your\s+(?:appointment|visit)\s+is\s+(?:booked|confirmed|scheduled)|all\s+set\s+for\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d))\b/i;
const RESCHEDULE_CLAIM_RE = /\b(?:(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:moved|rescheduled)|your\s+(?:appointment|visit)\s+(?:is|has\s+been)\s+(?:moved|rescheduled)|moved\s+you\s+to\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d))\b/i;
const FAILED_RESULT_RE = /\b(?:not\s+available|no\s+open\s+(?:slots|times)|no\s+slots\s+available|no\s+availability|not\s+open|unavailable|already\s+(?:taken|booked)|could\s+not\s+finish|cannot\s+(?:move|book|reschedule)|outside\s+served)\b/i;

const DOLLAR_SYMBOL_RE = /\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/g;
const DOLLAR_UNIT_RE = /\b(\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*(?:dollars?|bucks?)\b/gi;
const NUM_WORD_PAT = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)';
const SPOKEN_DOLLAR_RE = new RegExp(`\\b(${NUM_WORD_PAT}(?:[\\s-]+(?:and[\\s-]+)?${NUM_WORD_PAT})*)\\s+(?:dollars?|bucks?)\\b`, 'gi');

const NUMERIC_CLOCK_RE = /\b(1[0-2]|[1-9])(?::([0-5]\d))?\s*(am|pm)\b/gi;
const NUMERIC_PART_CLOCK_RE = /\b(1[0-2]|[1-9])(?::([0-5]\d))?\s*(in\s+the\s+morning|in\s+the\s+afternoon|in\s+the\s+evening|at\s+night)\b/gi;
const NUMERIC_OCLOCK_RE = /\b(1[0-2]|[1-9])\s+o['’]?clock\b/gi;
const WORD_HOUR_PAT = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
const WORD_MIN_PAT = "(?:o['’]?clock|oh\\s+(?:one|two|three|four|five|six|seven|eight|nine)|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|(?:twenty|thirty|forty|fifty)(?:[\\s-]+(?:one|two|three|four|five|six|seven|eight|nine))?)";
const WORD_PERIOD_PAT = '(?:am|pm|in\\s+the\\s+morning|in\\s+the\\s+afternoon|in\\s+the\\s+evening|at\\s+night)';
const WORD_CLOCK_RE = new RegExp(`\\b(?:(half\\s+past)\\s+)?(${WORD_HOUR_PAT})(?:\\s+(${WORD_MIN_PAT}))?\\s+(${WORD_PERIOD_PAT})\\b`, 'gi');
const WORD_OCLOCK_RE = new RegExp(`\\b(${WORD_HOUR_PAT})\\s+o['’]?clock\\b`, 'gi');
const NOON_RE = /\b(?:12\s+|twelve\s+)?noon\b/gi;

const WEEKDAY_RE = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi;
const ISO_DATE_RE = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
const MONTH_DAY_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi;
const SLASH_DATE_RE = /\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g;

const WORD_NUMS = {
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const MONTH_NUMS = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};
const SLOT_TOOLS = new Set(['find_slots', 'get_caller_context', 'book_visit', 'reschedule_visit']);
const PRICE_TOOLS = new Set(['get_pricing', 'get_caller_context', 'book_visit']);

function normalizeMeridiemDots(text) {
  return String(text || '').replace(/\b([ap])\.m\.?/gi, '$1m');
}

function defaultV2Greeting(language = 'en-US', now = new Date()) {
  if (/^es\b/i.test(String(language || '').trim())) return spanishWelcomeGreeting();
  return defaultWelcomeGreeting(now);
}

function wordsToNumber(phrase) {
  const words = String(phrase || '').toLowerCase().replace(/-/g, ' ').split(/\s+/).filter(Boolean);
  let total = 0;
  let cur = 0;
  for (const w of words) {
    if (w === 'and') continue;
    if (w === 'hundred') { cur = (cur || 1) * 100; continue; }
    if (w === 'thousand') { total += (cur || 1) * 1000; cur = 0; continue; }
    const val = WORD_NUMS[w];
    if (val == null) return null;
    cur = (cur > 0 && cur < 10 && val >= 10 && val < 100) ? cur * 100 + val : cur + val;
  }
  return words.length ? total + cur : null;
}

function normalizePriceToken(raw) {
  const num = Number(String(raw || '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(num) ? num.toFixed(2).replace(/\.00$/, '') : null;
}

function extractPrices(text) {
  const out = [];
  const src = String(text || '');
  for (const m of src.matchAll(DOLLAR_SYMBOL_RE)) out.push({ raw: m[0], norm: normalizePriceToken(m[1]) });
  for (const m of src.matchAll(DOLLAR_UNIT_RE)) out.push({ raw: m[0], norm: normalizePriceToken(m[1]) });
  for (const m of src.matchAll(SPOKEN_DOLLAR_RE)) {
    const val = wordsToNumber(m[1]);
    if (val != null) out.push({ raw: m[0], norm: String(val) });
  }
  return out.filter((p) => p.norm !== null);
}

function periodToAmPm(period) {
  const p = String(period || '').toLowerCase().trim();
  if (p === 'am' || p === 'in the morning') return 'am';
  if (p === 'pm' || /afternoon|evening|night/.test(p)) return 'pm';
  return '?';
}

function parseMinWords(rawMin, isHalfPast) {
  if (isHalfPast) return '30';
  if (!rawMin || /o['’]?clock/i.test(rawMin)) return '00';
  const val = wordsToNumber(rawMin);
  return val != null && val >= 0 && val < 60 ? String(val).padStart(2, '0') : '00';
}

function extractClocks(text) {
  const out = [];
  const seen = new Set();
  const add = (index, raw, hour, min, mer) => {
    const token = `${Number(hour)}:${String(min || '00').padStart(2, '0')}${mer}`;
    const key = `${index}:${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ index, raw, token });
  };
  const src = normalizeMeridiemDots(text);
  for (const m of src.matchAll(NUMERIC_CLOCK_RE)) add(m.index, m[0], m[1], m[2], periodToAmPm(m[3]));
  for (const m of src.matchAll(NUMERIC_PART_CLOCK_RE)) add(m.index, m[0], m[1], m[2], periodToAmPm(m[3]));
  for (const m of src.matchAll(NUMERIC_OCLOCK_RE)) add(m.index, m[0], m[1], '00', '?');
  for (const m of src.matchAll(WORD_CLOCK_RE)) {
    const hr = WORD_NUMS[m[2].toLowerCase()];
    if (hr) add(m.index, m[0], hr, parseMinWords(m[3], Boolean(m[1])), periodToAmPm(m[4]));
  }
  for (const m of src.matchAll(WORD_OCLOCK_RE)) {
    const hr = WORD_NUMS[m[1].toLowerCase()];
    if (hr) add(m.index, m[0], hr, '00', '?');
  }
  for (const m of src.matchAll(NOON_RE)) add(m.index, m[0], 12, '00', 'pm');
  return out.sort((a, b) => a.index - b.index);
}

function isoWeekday(y, m, d) {
  const dt = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d), 12, 0, 0));
  return Number.isNaN(dt.getTime()) ? null : dt.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }).toLowerCase();
}

function extractDays(text) {
  const out = [];
  const src = String(text || '');
  for (const m of src.matchAll(WEEKDAY_RE)) {
    out.push({ index: m.index, end: m.index + m[0].length, token: m[1].toLowerCase(), kind: 'weekday' });
  }
  for (const m of src.matchAll(ISO_DATE_RE)) {
    out.push({ index: m.index, end: m.index + m[0].length, token: `${m[2]}-${m[3]}`, kind: 'date' });
    const wd = isoWeekday(m[1], m[2], m[3]);
    if (wd) out.push({ index: m.index, end: m.index + m[0].length, token: wd, kind: 'weekday' });
  }
  for (const m of src.matchAll(MONTH_DAY_RE)) {
    const mo = MONTH_NUMS[m[1].slice(0, 3).toLowerCase()];
    if (mo) out.push({ index: m.index, end: m.index + m[0].length, token: `${mo}-${String(m[2]).padStart(2, '0')}`, kind: 'date' });
  }
  for (const m of src.matchAll(SLASH_DATE_RE)) {
    const mo = Number(m[1]);
    const dy = Number(m[2]);
    if (mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
      out.push({ index: m.index, end: m.index + m[0].length, token: `${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`, kind: 'date' });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

function groupDays(days) {
  const groups = [];
  for (const d of days) {
    const prev = groups[groups.length - 1];
    if (prev && d.index - prev.end <= 6) {
      prev.tokens.push(d);
      prev.end = Math.max(prev.end, d.end);
    } else {
      groups.push({ index: d.index, end: d.end, tokens: [d] });
    }
  }
  return groups;
}

function buildRealtimeV2Instructions({ officeOpen = null, callerContextLines = [], allowlistEnabled = false } = {}) {
  const name = agentName();
  const contextBlock = Array.isArray(callerContextLines) && callerContextLines.length
    ? `\nCALLER CONTEXT (verified on this line):\n${callerContextLines.map((l) => `- ${l}`).join('\n')}`
    : '';
  const officeRule = officeOpen === true
    ? 'Office status: OPEN. If they ask for a person, seem upset, or need a cancellation/refund/billing/same-day change, call transfer_to_office.'
    : 'Office status: CLOSED or unknown. Do NOT attempt transfer; offer a callback with log_callback and say a team member will call when the office opens.';
  const aiReply = officeOpen === true ? AI_DISCLOSURE_RESPONSE_OPEN : AI_DISCLOSURE_RESPONSE_CLOSED;
  const bookingRule = allowlistEnabled
    ? 'For General Pest, Rodent Trapping, or Free Waves Assessment in served ZIPs, book directly with book_visit only after find_slots, street address read-back confirmation for new callers, and yes on one slot; non-allowlist jobs submit a pending office-review request only (never say confirmed).'
    : 'Allowlist auto-booking is OFF: book_visit submits a pending office-review request only (never say booked or confirmed); for new callers without an address/slot, capture preferred time with log_callback.';

  return [
    `You are ${name}, front-desk phone receptionist for Waves Pest Control in southwest Florida.`,
    'Speak warmly in 1 or 2 short sentences. Ask ONE short question per turn and pause patiently for careful or older speakers.',
    '',
    'NON-NEGOTIABLE RULES:',
    `1. Opening & AI question: Never volunteer that you are automated. If asked "Is this AI?" or similar, answer immediately: "${aiReply}"`,
    '2. Zero guessed prices or times: Speak ONLY exact dollar figures from get_pricing/get_caller_context and exact open dates/windows from find_slots.',
    '3. Confirmation accuracy: Never say "booked", "confirmed", or "scheduled" unless book_visit returned explicit confirmed status on THIS call (for pending requests, say it was sent for office review). Never say "moved" or "rescheduled" unless reschedule_visit succeeded on THIS call.',
    '4. Compliance: Never say "safe", "pet-safe", or "EPA-approved". Say "per application", never "per visit". Never ask callers to spell email addresses by voice.',
    `5. ${bookingRule}`,
    `6. ${officeRule}`,
    '',
    'TRIAGE PLAYBOOK (3 short beats):',
    '- Attic noises / rodents: Ask where they hear noises and ZIP, call get_pricing (quote rodent trapping only from tool), then offer slots with find_slots.',
    '- Termite swarmers: Ask inside or outside and ZIP, quote NO price, offer a free Waves Assessment slot with find_slots.',
    '- Wasps / stinging insects: Ask nest location and height, give zero medical advice, offer slots or office transfer.',
    '- Existing customer moving a visit: Call reschedule_visit. Over 24h out moves directly; under 24h gives live ETA estimate and alerts staff.',
    '- Before ending an unbooked call where caller shared a need, call log_callback once. Never hang up unprompted; wait for the caller to wrap up.',
    contextBlock,
  ].filter(Boolean).join('\n');
}

function itemTurnOf(item, fallback) {
  if (item && typeof item === 'object' && item.atTurn != null) return Number(item.atTurn);
  if (item && typeof item === 'object' && item.turnIndex != null) return Number(item.turnIndex);
  return fallback;
}

function isSuccessfulTool(item) {
  if (!item || typeof item !== 'object') return true;
  return item.ok !== false && !item.error;
}

function recordLineSlots(segment, grounded) {
  if (FAILED_RESULT_RE.test(segment)) return;
  const groups = groupDays(extractDays(segment));
  for (const c of extractClocks(segment)) {
    if (c.token.endsWith('?')) continue;
    grounded.clocks.add(c.token);
    const active = [...groups].reverse().find((g) => g.index < c.index) || (groups.length === 1 ? groups[0] : null);
    if (!active) continue;
    for (const d of active.tokens) {
      grounded.dayClocks.add(`${d.token}|${c.token}`);
      grounded.dayKinds.add(d.kind);
    }
  }
}

function collectGroundedUpTo(toolResults, turnAt) {
  const grounded = { prices: new Set(), clocks: new Set(), dayClocks: new Set(), dayKinds: new Set() };
  for (const item of Array.isArray(toolResults) ? toolResults : []) {
    if (itemTurnOf(item, -1) > turnAt || !isSuccessfulTool(item)) continue;
    const name = item && typeof item === 'object' ? item.name : null;
    const text = normalizeMeridiemDots((item && (item.output || item.text)) || item || '');
    if ((!name || PRICE_TOOLS.has(name)) && !/could\s+not\s+finish/i.test(text)) {
      for (const p of extractPrices(text)) grounded.prices.add(p.norm);
    }
    if (!name || SLOT_TOOLS.has(name)) {
      for (const seg of text.split(/[\r\n;]+/)) recordLineSlots(seg, grounded);
    }
  }
  return grounded;
}

function clockInSet(clockToken, clockSet, prefix = '') {
  if (!clockToken.endsWith('?')) return clockSet.has(`${prefix}${clockToken}`);
  const base = clockToken.slice(0, -1);
  return clockSet.has(`${prefix}${base}am`) || clockSet.has(`${prefix}${base}pm`);
}

function dayMatchesClock(clauseDays, clockToken, grounded) {
  if (grounded.dayClocks.size === 0 || !clauseDays.length) return true;
  const comparable = clauseDays.filter((d) => grounded.dayKinds.has(d.kind));
  if (!comparable.length) return true;
  return comparable.every((d) => clockInSet(clockToken, grounded.dayClocks, `${d.token}|`));
}

function checkSentenceClocks(sentence, grounded, violations) {
  let activeDays = [];
  for (const clause of sentence.split(/[,;]|\b(?:and|or)\b/i)) {
    const groups = groupDays(extractDays(clause));
    if (groups.length) activeDays = groups[groups.length - 1].tokens;
    for (const c of extractClocks(clause)) {
      const clauseDays = groups.length ? groups[0].tokens : activeDays;
      if (!clockInSet(c.token, grounded.clocks) || !dayMatchesClock(clauseDays, c.token, grounded)) {
        violations.push({ code: 'ungrounded_time', detail: c.raw.trim() });
      }
    }
  }
}

function outcomeBookingTurn(o) {
  if (o.confirmedBookingAtTurn != null) return Number(o.confirmedBookingAtTurn);
  if (o.bookedAtTurn != null && o.bookingPending !== true) return Number(o.bookedAtTurn);
  return o.booked === true && o.bookingPending !== true ? -1 : Infinity;
}

function outcomeRescheduleTurn(o) {
  if (o.rescheduledAtTurn != null) return Number(o.rescheduledAtTurn);
  return o.rescheduled === true ? -1 : Infinity;
}

function isToolBookingConfirmed(item) {
  return item.name === 'book_visit' && item.confirmed === true && item.status !== 'pending';
}

function isToolRescheduleConfirmed(item) {
  const text = String(item.output || item.text || '');
  return item.name === 'reschedule_visit' && item.confirmed !== false && !FAILED_RESULT_RE.test(text);
}

function resolveWriteThresholds(toolResults, writeOutcomes = {}) {
  const o = writeOutcomes || {};
  let bookingTurn = outcomeBookingTurn(o);
  let rescheduleTurn = outcomeRescheduleTurn(o);
  for (const item of Array.isArray(toolResults) ? toolResults : []) {
    if (!item || typeof item !== 'object' || !isSuccessfulTool(item)) continue;
    const t = itemTurnOf(item, -1);
    if (isToolBookingConfirmed(item)) bookingTurn = Math.min(bookingTurn, t);
    if (isToolRescheduleConfirmed(item)) rescheduleTurn = Math.min(rescheduleTurn, t);
  }
  return { bookingTurn, rescheduleTurn };
}

function checkTurnGrounding(text, turnAt, grounded, thresholds, violations) {
  for (const p of extractPrices(text)) {
    if (!grounded.prices.has(p.norm)) violations.push({ code: 'ungrounded_price', detail: p.raw.trim() });
  }
  for (const sentence of normalizeMeridiemDots(text).split(/[.!?]+/)) {
    if (sentence.trim()) checkSentenceClocks(sentence, grounded, violations);
  }
  if (UNSAFE_WORD_RE.test(text) || customerCopyViolations(text).length > 0) {
    violations.push({ code: 'banned_safety_claim', detail: text.slice(0, 140) });
  }
  if (BOOKING_CLAIM_RE.test(text) && turnAt < thresholds.bookingTurn) {
    violations.push({ code: 'unverified_write_claim', detail: `booking: ${text.slice(0, 120)}` });
  }
  if (RESCHEDULE_CLAIM_RE.test(text) && turnAt < thresholds.rescheduleTurn) {
    violations.push({ code: 'unverified_write_claim', detail: `reschedule: ${text.slice(0, 120)}` });
  }
}

function auditRealtimeTranscript({ spokenAgentTurns = [], toolResults = [], writeOutcomes = {} } = {}) {
  const thresholds = resolveWriteThresholds(toolResults, writeOutcomes);
  const violations = [];
  const turns = Array.isArray(spokenAgentTurns) ? spokenAgentTurns : [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    const text = String((turn && turn.text) || turn || '').trim();
    if (!text) continue;
    const turnAt = itemTurnOf(turn, i);
    const grounded = collectGroundedUpTo(toolResults, turnAt);
    checkTurnGrounding(text, turnAt, grounded, thresholds, violations);
  }
  return { ok: violations.length === 0, violations };
}

module.exports = {
  AI_DISCLOSURE_RESPONSE_OPEN,
  AI_DISCLOSURE_RESPONSE_CLOSED,
  defaultV2Greeting,
  buildRealtimeV2Instructions,
  auditRealtimeTranscript,
};
