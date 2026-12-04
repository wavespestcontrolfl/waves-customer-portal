/**
 * Waves Front Desk V2 — Lean spoken prompt & deterministic post-call truth audit.
 *
 * Owner rulings (2026-12-03 "OK GO"):
 * - Keep normal Waves greeting (honors Nov 4 ruling: no unprompted AI opener).
 * - If caller asks "Is this AI?", say yes immediately and offer a live office person.
 * - Never ask caller to spell email addresses by voice.
 * - Never invent a dollar price, appointment time, or booking/reschedule confirmation.
 * - Never say "safe", "pet-safe", or "EPA-approved"; always "per application".
 */

const { agentName } = require('./relay-protocol');
const { customerCopyViolations } = require('../service-report/technician-report-copy');

const GREETING_LINE = 'Waves Pest Control, this is {name}. How can I help?';
const AI_DISCLOSURE_RESPONSE_OPEN =
  "Yes, I'm the Waves automated assistant — would you like me to connect you with a person in our office right now?";
const AI_DISCLOSURE_RESPONSE_CLOSED =
  "Yes, I'm the Waves automated assistant — the office is closed right now, or I can have a Waves team member call you back when we open.";

const UNSAFE_WORD_RE = /\b(?:safe|pet[-\s]?safe|kid[-\s]?safe|child[-\s]?safe|eco[-\s]?friendly|epa[-\s]?approved)\b/i;
const WRITE_CLAIM_RE = /\b(?:i(?:'ve| have)?\s+(?:booked|confirmed|scheduled|moved|rescheduled)|your\s+(?:appointment|visit)\s+is\s+(?:booked|confirmed|scheduled|moved|rescheduled)|all\s+set\s+for\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d))\b/i;
const DOLLAR_RE = /\$\s*\d+(?:,\d{3})*(?:\.\d{1,2})?/g;
const CLOCK_RE = /\b(?:1[0-2]|[1-9])(?::[0-5]\d)?\s*(?:am|pm|a\.m\.|p\.m\.)\b/gi;

function defaultV2Greeting() {
  return GREETING_LINE.replace('{name}', agentName());
}

function normalizePriceToken(raw) {
  const num = Number(String(raw || '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(num) ? num.toFixed(2).replace(/\.00$/, '') : null;
}

function normalizeClockToken(raw) {
  const m = String(raw || '').trim().toLowerCase().replace(/\./g, '').match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = m[2] || '00';
  return `${h}:${min}${m[3]}`;
}

function buildRealtimeV2Instructions({
  officeOpen = null,
  callerContextLines = [],
  allowlistEnabled = false,
} = {}) {
  const name = agentName();
  const contextBlock = Array.isArray(callerContextLines) && callerContextLines.length
    ? `\nCALLER CONTEXT (verified on this line):\n${callerContextLines.map((l) => `- ${l}`).join('\n')}`
    : '';
  const officeRule = officeOpen === true
    ? 'Office status: OPEN. If they ask for a person, seem upset, or need a cancellation/refund/billing/same-day change, call transfer_to_office.'
    : 'Office status: CLOSED or unknown. Do NOT attempt transfer; offer a callback with log_callback and say a team member will call when the office opens.';
  const aiReply = officeOpen === true ? AI_DISCLOSURE_RESPONSE_OPEN : AI_DISCLOSURE_RESPONSE_CLOSED;
  const bookingRule = allowlistEnabled
    ? 'Book directly with book_visit only after calling find_slots, confirming the street address read-back for new callers, and getting a yes on one slot.'
    : 'Use book_visit only for existing verified customers (pending office review); for new callers capture their preferred time with log_callback.';

  return [
    `You are ${name}, front-desk phone receptionist for Waves Pest Control in southwest Florida.`,
    'Speak warmly in 1 or 2 short sentences. Ask ONE short question per turn and pause patiently for careful or older speakers.',
    '',
    'NON-NEGOTIABLE RULES:',
    `1. Opening & AI question: Never volunteer that you are automated. If asked "Is this AI?" or similar, answer immediately: "${aiReply}"`,
    '2. Zero guessed prices or times: Speak ONLY exact dollar figures from get_pricing/get_caller_context and exact open windows from find_slots.',
    '3. Never say booked or moved unless book_visit or reschedule_visit returned success on THIS call.',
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

function collectGroundedTokens(toolResults = []) {
  const prices = new Set();
  const clocks = new Set();
  for (const item of Array.isArray(toolResults) ? toolResults : []) {
    const text = String((item && (item.output || item.text)) || item || '');
    for (const m of text.match(DOLLAR_RE) || []) {
      const norm = normalizePriceToken(m);
      if (norm) prices.add(norm);
    }
    for (const m of text.match(CLOCK_RE) || []) {
      const norm = normalizeClockToken(m);
      if (norm) clocks.add(norm);
    }
  }
  return { prices, clocks };
}

function checkTurnGrounding(text, grounded, writeSucceeded, violations) {
  for (const m of text.match(DOLLAR_RE) || []) {
    const norm = normalizePriceToken(m);
    if (norm && !grounded.prices.has(norm)) {
      violations.push({ code: 'ungrounded_price', detail: m.trim() });
    }
  }
  for (const m of text.match(CLOCK_RE) || []) {
    const norm = normalizeClockToken(m);
    if (norm && !grounded.clocks.has(norm)) {
      violations.push({ code: 'ungrounded_time', detail: m.trim() });
    }
  }
  if (UNSAFE_WORD_RE.test(text) || customerCopyViolations(text).length > 0) {
    violations.push({ code: 'banned_safety_claim', detail: text.slice(0, 140) });
  }
  if (!writeSucceeded && WRITE_CLAIM_RE.test(text)) {
    violations.push({ code: 'unverified_write_claim', detail: text.slice(0, 140) });
  }
}

function auditRealtimeTranscript({
  spokenAgentTurns = [],
  toolResults = [],
  writeOutcomes = {},
} = {}) {
  const grounded = collectGroundedTokens(toolResults);
  const writeSucceeded = Boolean(
    writeOutcomes && (writeOutcomes.booked === true || writeOutcomes.rescheduled === true),
  );
  const violations = [];
  for (const turn of Array.isArray(spokenAgentTurns) ? spokenAgentTurns : []) {
    const text = String((turn && turn.text) || turn || '').trim();
    if (!text) continue;
    checkTurnGrounding(text, grounded, writeSucceeded, violations);
  }
  return { ok: violations.length === 0, violations };
}

module.exports = {
  GREETING_LINE,
  AI_DISCLOSURE_RESPONSE_OPEN,
  AI_DISCLOSURE_RESPONSE_CLOSED,
  defaultV2Greeting,
  buildRealtimeV2Instructions,
  auditRealtimeTranscript,
};
