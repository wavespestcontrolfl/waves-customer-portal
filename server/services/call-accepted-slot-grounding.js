'use strict';

// Closed-vocabulary date/hour grounding for inbound commercial range bookings
// (`groundAcceptedNewBooking` in call-reschedule-agreement.js).
const { etDateString, addETDays } = require('../utils/datetime-et');
const { statedDateComponents } = require('./reschedule-date-evidence');

const CLOSED_AMBIGUOUS_DAY_RE = /\b(?:(?:next|the\s+following|following)\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|week)|(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+(?:a\s+week|two\s+weeks)\s+from\s+now|(?:in\s+)?(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+(?:days?|weeks?)\s+(?:from\s+(?:now|today)|away|out)|in\s+(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+(?:days?|weeks?))\b/gi;
const CLOSED_MONTH_DAY_RE = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan\.?|feb\.?|mar\.?|apr\.?|jun\.?|jul\.?|aug\.?|sep\.?|sept\.?|oct\.?|nov\.?|dec\.?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b/gi;
const CLOSED_SLASH_DATE_RE = /(?<!\d)\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b(?!\d)/g;
const CLOSED_DAY_NEGATION_RE = /\b(?:not|no|never|impossible|can'?t|cannot|won'?t|don'?t|doesn'?t|isn'?t|aren'?t|bad|unavailable|busy|cancel|skip|instead)\b/i;
const SCHEDULING_CONTEXT_RE = /\b(?:come\s+(?:out|by|over)|get\s+(?:it|you|that|someone|him|her)\s+(?:done|out|in|taken|treated|scheduled|booked)|(?:schedul|book|put|punch|fit|squeeze)\w*\s+(?:you|us|it|that|this|your|our|my|the\s+(?:visit|appointment|treatment|service|job))|(?:you(?:'re|\s+are)|we(?:'re|\s+are)|it(?:'s|\s+is))\s+(?:booked|scheduled)|(?:your|our|my|this|that)\s+(?:appoint\w*|visit|treatment|service)|(?:stop|swing|drop|pop)\s+by|head\s+out|send\s+(?:a|our|some|him|her)|see\s+you|how\s+(?:does|about)\s+(?:today|tonight|tomorrow|this|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d)|do\s+(?:it|that|the\s+(?:treatment|service|job)))\b/i;
const PAST_OBSERVATION_RE = /\b(?:saw|noticed|found|spotted|started|began|happened|sprayed|moved\s+in|bought)\b|\b(?:i|we)\s+(?:just\s+)?(?:booked|scheduled|visited|treated|serviced|had|finished|completed)\b|\b(?:another|other|someone\s+else|different|previous|earlier|prior|last)\s+(?:customer|client|account|property|job|visit|appointment|caller|person|place|house|business|one)\b/i;
const OFFICE_HOURS_RE = /\b(?:we|they|office|store|shop|business|building|branch|gate|doors?|lot|facility|place)\s+(?:closes?|closed|opens?|opened|locks?|hours?)\b|\b(?:i|we)\s+(?:have\s+a\s+meeting|get\s+off|leave|clock\s+out|finish\s+work)\b|\bmy\s+shift\b/i;
const LATER_REVISION_RE = /\b(?:actually|wait|sorry|instead|rather|prefer|better|earlier|later|make\s+it|move\s+(?:it|that|the)|push\s+(?:it|that|the)|switch\s+(?:it|to)|change\s+(?:it|to)|reschedul\w*|how\s+about|what\s+about|can\s+we\s+do|let'?s\s+do|works?\s+(?:better|best|great|fine|good|for\s+(?:us|me|you)))\b|\?/i;
const ACCEPT_REJECTION_RE = /\b(?:too\s+(?:early|late)|won'?t\s+work|doesn'?t\s+work)\b/i;
const LATER_WITHDRAWAL_RE = /\b(?:cancel(?:l?ed|l?ing)?|never\s*mind|forget\s+(?:it|about\s+it)|hold\s+off|don'?t\s+(?:book|schedule|send|come|put\s+us\s+down)|do\s+not\s+(?:book|schedule|send|come|put\s+us\s+down)|(?:can'?t|cannot|won'?t)\s+(?:do|make)\s+(?:it|that|this|\d|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)|call\s+(?:you\s+)?back|let\s+me\s+(?:check|talk|think|ask)|need\s+to\s+(?:check|talk|think|ask)|reschedul(?:e|ed|ing)|move\s+(?:it|the\s+(?:appointment|visit|time|date))|push\s+(?:it|the\s+(?:appointment|visit|time|date)))\b/i;
const NEAREST_LEAD = /^\s*(?:this coming|this|coming)\s+/i;

const HOUR_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const HOUR_WORD_ALT = Object.keys(HOUR_WORDS).join('|');
const STRIP_NON_HOUR_RES = [
  /\$\s*\d+(?:,\d{3})*(?:\.\d{1,2})?|\b\d+(?:,\d{3})*(?:\.\d{1,2})?\s*(?:dollars?|bucks)\b/gi,
  new RegExp(`\\b(?:\\d{1,4}|${HOUR_WORD_ALT})\\s+(?:days?|weeks?|months?|years?|minutes?|hours?|hills?|mounds?|rooms?|bays?|units?|suites?|buildings?|percent|%|sqft|sq\\.?\\s*ft\\.?|acres?|treatments?|visits?|times?|dogs?|cats?|pets?)\\b`, 'gi'),
  CLOSED_MONTH_DAY_RE, CLOSED_SLASH_DATE_RE, /\b\d{1,2}(?:st|nd|rd|th)\b/gi,
];
const DISQUALIFIED_CLOCK_RE = new RegExp(`\\b(?:by|before|after|until|til|around|about|between)\\s+(?:\\d{1,2}(?::\\d{2})?|${HOUR_WORD_ALT}|noon|midnight)\\b`, 'i');
const EXPLICIT_HOUR_RE = new RegExp(`\\b(\\d{1,2}|${HOUR_WORD_ALT})(?::(\\d{2}))?(?:\\s*o['’]?clock)?\\s*(?:(am|pm)|(?:in\\s+the\\s+|this\\s+)(morning|afternoon|evening))\\b`, 'gi');
const BARE_NUM_CLOCK_RE = /(?:^|[\s,;(])(?:(?:at|for)\s+)?(\d{1,2})(?::(\d{2}))?(?:\s*o['’]?clock)?(?=[\s,.?!;)]|$)/gi;
const BARE_WORD_CLOCK_RE = new RegExp(`\\b(?:(?:at|for)\\s+(${HOUR_WORD_ALT})\\b|(${HOUR_WORD_ALT})\\s*o['’]?clock\\b)`, 'gi');
const LATER_BARE_HOUR_RE = new RegExp(`\\b(?:(?:make\\s+it|to|do|try|how\\s+about|what\\s+about|instead\\s+of)\\s+(1[0-2]|[1-9]|${HOUR_WORD_ALT})\\b|(1[0-2]|[1-9]|${HOUR_WORD_ALT})\\s+(?:instead|works?|please|is\\s+(?:good|fine|better|great|perfect))\\b)`, 'gi');
const CLAUSE_SPLIT_RE = /(?<=[.!?\n;])\s+|,\s*\b(?:but|so|however|though|although)\b/i;

function clausesOf(raw) {
  return String(raw || '').split(CLAUSE_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
}

function clauseAt(raw, idx) {
  let pos = 0;
  for (const part of String(raw || '').split(CLAUSE_SPLIT_RE)) {
    const start = String(raw || '').indexOf(part, pos);
    if (idx >= start && idx <= start + part.length) return part;
    pos = start + part.length;
  }
  return String(raw || '');
}

function dayRulesFor(nearestDate) {
  const parse = (m, s) => { const d = statedDateComponents(m, s); return d ? nearestDate(d, s) : null; };
  return [
    [CLOSED_AMBIGUOUS_DAY_RE, () => 'ambiguous_date'],
    [/\b(?:the\s+)?day\s+after\s+tomorrow\b/gi, (_, s) => etDateString(addETDays(s, 2))],
    [/\btomorrow\b/gi, (_, s) => etDateString(addETDays(s, 1))],
    [/\b(?:today|tonight|this\s+(?:morning|afternoon|evening))\b/gi, (_, s) => etDateString(s)],
    [CLOSED_MONTH_DAY_RE, parse],
    [CLOSED_SLASH_DATE_RE, parse],
    [/\b(?:(?:this\s+coming|this|coming)\s+)?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|tues|weds|thurs)\b/gi, (m, s) => parse(m.replace(NEAREST_LEAD, ''), s)],
  ];
}

function classifyDayClause(resolved, clause) {
  const inRev = LATER_REVISION_RE.test(clause);
  if (resolved === 'ambiguous_date') return { date: resolved, schedulable: false, conflict: inRev || SCHEDULING_CONTEXT_RE.test(clause), unrelated: false };
  if (CLOSED_DAY_NEGATION_RE.test(clause)) return { date: 'negated_date', schedulable: false, conflict: true, unrelated: false };
  if (PAST_OBSERVATION_RE.test(clause) || (OFFICE_HOURS_RE.test(clause) && !inRev)) return { date: resolved, schedulable: false, conflict: false, unrelated: true };
  const schedulable = SCHEDULING_CONTEXT_RE.test(clause);
  return { date: resolved, schedulable, conflict: schedulable || inRev, unrelated: false };
}

function resolvedDayMentionsInTurn(raw, started, nearestDate) {
  const found = [];
  const orig = String(raw || '');
  let text = orig;
  for (const [re, resolver] of dayRulesFor(nearestDate)) {
    text = text.replace(re, (m, off) => {
      const resolved = resolver(m, started);
      if (resolved) found.push(classifyDayClause(resolved, clauseAt(orig, off)));
      return ' '.repeat(m.length);
    });
  }
  return found;
}

function acceptedSlotDateGrounded(ctx, commitTurnIdx, tools) {
  const { nearestDate, wordsStateSlot } = tools;
  if (ctx.relative) {
    if (typeof ctx.words?.hour !== 'string') return 'agreed_slot_words_missing';
    return wordsStateSlot(ctx.words, ctx.slot, ctx.started, null, true, ctx.relativeQuotes) ? null : 'agreed_slot_words_mismatch';
  }
  const perTurn = ctx.turns.map((t) => resolvedDayMentionsInTurn(t.raw, ctx.started, nearestDate));
  const matchedIdx = perTurn.slice(0, commitTurnIdx + 1)
    .reduce((acc, list, i) => (list.some((x) => x.schedulable && x.date === ctx.slot.date) ? i : acc), -1);
  if (matchedIdx < 0) return 'date_ungrounded';
  return perTurn.slice(matchedIdx).some((list) => list.some((x) => x.conflict && x.date !== ctx.slot.date)) ? 'conflicting_later_date' : null;
}

function hasLaterSlotConflict(ctx, commitTurnIdx, tools) {
  for (const t of ctx.turns.slice(commitTurnIdx + 1)) {
    const days = resolvedDayMentionsInTurn(t.raw, ctx.started, tools.nearestDate);
    if (days.some((x) => x.conflict && x.date !== ctx.slot.date)) return 'conflicting_later_date';
    for (const c of clausesOf(t.raw)) {
      const inSlot = SCHEDULING_CONTEXT_RE.test(c) || LATER_REVISION_RE.test(c);
      if (!inSlot || (OFFICE_HOURS_RE.test(c) && !LATER_REVISION_RE.test(c))) continue;
      const hrs = clockHourReadingsInTurn(c, tools, true);
      if (hrs.some((r) => r.offHour || r.hour24 !== ctx.slot.hour24)) return 'conflicting_later_hour';
      if (hrs.length > 0 && CLOSED_DAY_NEGATION_RE.test(c)) return 'booking_withdrawn';
    }
    if (LATER_WITHDRAWAL_RE.test(t.raw)) return 'booking_withdrawn';
  }
  return null;
}

function toHourNumber(tok) {
  const n = /^\d{1,2}$/.test(tok) ? Number(tok) : HOUR_WORDS[String(tok || '').toLowerCase()];
  return n >= 1 && n <= 12 ? n : null;
}

function hasOffHourMinutePhrase(text, { slotTokens, hourHasMinutes }) {
  if (!slotTokens || !hourHasMinutes) return false;
  const toks = slotTokens(text);
  return toks.some((t, i) => (toHourNumber(t) != null || t === 'noon' || t === 'midnight')
    && toks[i + 1] !== 'hundred' && toks[i + 1] !== 'thousand'
    && hourHasMinutes(toks, [i, i + 1]));
}

function clockHourReadingsInTurn(raw, tools, includeLaterBare = false) {
  const { joinMeridiem, businessHour } = tools;
  let text = joinMeridiem(String(raw || ''));
  for (const re of STRIP_NON_HOUR_RES) text = text.replace(re, ' ');
  if (DISQUALIFIED_CLOCK_RE.test(text) || hasOffHourMinutePhrase(text, tools)) return [{ offHour: true }];
  const readings = [];
  text = text.replace(/\b(noon|midnight)\b/gi, (_, w) => { readings.push({ hour24: w.toLowerCase() === 'noon' ? 12 : 0, offHour: false }); return ' '; });
  text = text.replace(EXPLICIT_HOUR_RE, (_, tok, mins, ampm, part) => {
    const n = toHourNumber(tok);
    if (!n) return ' ';
    if (mins && mins !== '00') { readings.push({ offHour: true }); return ' '; }
    const isPm = ampm ? ampm.toLowerCase() === 'pm' : part.toLowerCase() !== 'morning';
    readings.push({ hour24: (n % 12) + (isPm ? 12 : 0), offHour: false });
    return ' ';
  });
  text = text.replace(BARE_NUM_CLOCK_RE, (full, h, mins, off, src) => {
    const n = toHourNumber(h);
    if (!n || /^0/.test(h)) return full;
    if (mins && mins !== '00') { readings.push({ offHour: true }); return ' '; }
    const hasCue = /(?:at|for)\s+\d|o['’]?clock|:00/i.test(full) || (src[off + full.length] === '?' && /^\s*\d{1,2}$/.test(full.trim()));
    if (!hasCue) return full;
    readings.push({ hour24: businessHour(n), offHour: false });
    return ' ';
  });
  text = text.replace(BARE_WORD_CLOCK_RE, (_, w1, w2) => {
    readings.push({ hour24: businessHour(HOUR_WORDS[(w1 || w2).toLowerCase()]), offHour: false });
    return ' ';
  });
  if (includeLaterBare) {
    text.replace(LATER_BARE_HOUR_RE, (_, t1, t2) => {
      const n = toHourNumber(t1 || t2);
      if (n) readings.push({ hour24: businessHour(n), offHour: false });
      return ' ';
    });
  }
  return readings;
}

function turnHourMatches(turn, hour24, tools) {
  const readings = clockHourReadingsInTurn(turn.raw, tools);
  return readings.length > 0 && readings.every((r) => !r.offHour && r.hour24 === hour24);
}

function acceptanceBoundToSlot(turns, acceptTurns, commitTurns, hour24, tools) {
  const commitIdxs = new Set(commitTurns.map((t) => turns.indexOf(t)));
  return acceptTurns.some((t) => {
    const idx = turns.indexOf(t);
    if (commitIdxs.has(idx - 1)) return true;
    if (!commitIdxs.has(idx + 1)) return false;
    const prior = turns[idx - 1];
    return turnHourMatches(t, hour24, tools) || (prior && prior.agent && turnHourMatches(prior, hour24, tools));
  });
}

function acceptedSlotHourGrounded(ctx, commitTurns, acceptTurns, tools) {
  if (acceptTurns.some((t) => ACCEPT_REJECTION_RE.test(t.raw))) return 'caller_acceptance_not_of_the_slot';
  if ([...commitTurns, ...acceptTurns].some((t) => resolvedDayMentionsInTurn(t.raw, ctx.started, tools.nearestDate).some((x) => !x.unrelated && x.date !== ctx.slot.date))) return 'conflicting_later_date';
  const readings = [...commitTurns.flatMap((t) => clockHourReadingsInTurn(t.raw, tools)), ...acceptTurns.flatMap((t) => clockHourReadingsInTurn(t.raw, tools, true))];
  if (!readings.length || readings.some((r) => r.offHour || r.hour24 !== ctx.slot.hour24)) return 'hour_ungrounded';
  return acceptanceBoundToSlot(ctx.turns, acceptTurns, commitTurns, ctx.slot.hour24, tools) ? null : 'caller_acceptance_not_of_the_slot';
}

module.exports = { acceptedSlotDateGrounded, acceptedSlotHourGrounded, hasLaterSlotConflict };
