'use strict';

/**
 * Closed-vocabulary date and hour grounding for inbound commercial range
 * bookings (`groundAcceptedNewBooking` in call-reschedule-agreement.js).
 *
 * Uses only closed calendar/number vocabulary (never open-ended intent-word
 * lists):
 *  - Date: the booked ET date must resolve from a transcript turn on or before
 *    the commitment turn, with no negated or conflicting later day mention.
 *  - Hour: the booked on-the-hour time must appear unambiguously in the
 *    commitment or acceptance turn, rejecting bounds ("by 4"), off-hour
 *    minutes ("4:30", "four thirty"), and conflicting parts of day.
 */

const { etDateString, addETDays } = require('../utils/datetime-et');
const { statedDateComponents } = require('./reschedule-date-evidence');

const CLOSED_AMBIGUOUS_DAY_RE = /\b(?:(?:next|the\s+following|following)\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|week)|(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+(?:a\s+week|two\s+weeks)\s+from\s+now|(?:in\s+)?(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+(?:days?|weeks?)\s+(?:from\s+(?:now|today)|away|out)|in\s+(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+(?:days?|weeks?))\b/gi;
const CLOSED_MONTH_DAY_RE = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan\.?|feb\.?|mar\.?|apr\.?|jun\.?|jul\.?|aug\.?|sep\.?|sept\.?|oct\.?|nov\.?|dec\.?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b/gi;
const CLOSED_SLASH_DATE_RE = /(?<!\d)\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b(?!\d)/g;
const CLOSED_DAY_NEGATION_RE = /\b(?:not|no|never|impossible|can'?t|cannot|won'?t|don'?t|doesn'?t|isn'?t|aren'?t|bad|unavailable|busy|cancel|skip|instead)\b/i;
const SCHEDULING_CONTEXT_RE = /\b(?:tech(?:nician)?\s+(?:in|out|over|coming|there)|come\s+(?:out|by|over)|get\s+(?:it|you|that|someone|him|her)\s+(?:done|out|in|taken|treated|scheduled|booked)|(?:schedul|book|appoint|visit|treat|spray|servic)\w*|(?:stop|swing|drop|pop)\s+by|head\s+out|send\s+(?:a|our|some|him|her)|(?:put|punch|fit|squeeze)\s+you\s+(?:in|on|down)|see\s+you|how\s+(?:does|about)\s+(?:today|tonight|tomorrow|this|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d)|do\s+(?:it|that|the\s+(?:treatment|service|job)))\b/i;
const PAST_OBSERVATION_RE = /\b(?:saw|noticed|found|spotted|started|began|happened|sprayed|moved\s+in|bought)\b/i;
const NEAREST_LEAD = /^\s*(?:this coming|this|coming)\s+/i;

const HOUR_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};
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

function sentenceAt(raw, idx) {
  const before = raw.slice(0, idx);
  const start = Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf('\n')) + 1;
  const endRel = raw.slice(idx).search(/[.!?\n]/);
  return raw.slice(start, endRel === -1 ? raw.length : idx + endRel);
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

function classifyDaySentence(resolved, sent, slotHour24, tools) {
  if (resolved === 'ambiguous_date') return { date: resolved, schedulable: false };
  if (CLOSED_DAY_NEGATION_RE.test(sent)) return { date: 'negated_date', schedulable: false };
  if (PAST_OBSERVATION_RE.test(sent)) return { date: resolved, schedulable: false };
  const hasSlotHour = slotHour24 != null && tools && turnHourMatches({ raw: sent }, slotHour24, tools);
  const schedulable = SCHEDULING_CONTEXT_RE.test(sent) || hasSlotHour;
  return { date: resolved, schedulable };
}

function resolvedDayMentionsInTurn(raw, started, nearestDate, slotHour24, tools) {
  const found = [];
  const orig = String(raw || '');
  let text = orig;
  for (const [re, resolver] of dayRulesFor(nearestDate)) {
    text = text.replace(re, (m, off) => {
      const resolved = resolver(m, started);
      if (resolved) found.push(classifyDaySentence(resolved, sentenceAt(orig, off), slotHour24, tools));
      return ' '.repeat(m.length);
    });
  }
  return found;
}

function acceptedSlotDateGrounded(ctx, commitTurnIdx, tools) {
  const { nearestDate, wordsStateSlot } = tools;
  if (ctx.relative) {
    if (typeof ctx.words?.hour !== 'string') return 'agreed_slot_words_missing';
    if (!wordsStateSlot(ctx.words, ctx.slot, ctx.started, null, true, ctx.relativeQuotes)) return 'agreed_slot_words_mismatch';
    return hasLaterSlotConflict(ctx, commitTurnIdx, tools);
  }
  const perTurn = ctx.turns.map((t) => resolvedDayMentionsInTurn(t.raw, ctx.started, nearestDate, ctx.slot.hour24, tools));
  const matchedIdx = perTurn.slice(0, commitTurnIdx + 1)
    .reduce((acc, list, i) => (list.some((x) => x.schedulable && x.date === ctx.slot.date) ? i : acc), -1);
  if (matchedIdx < 0) return 'date_ungrounded';
  return perTurn.slice(matchedIdx).some((list) => list.some((x) => x.date !== ctx.slot.date)) ? 'conflicting_later_date' : null;
}

function hasLaterSlotConflict(ctx, commitTurnIdx, tools) {
  const laterTurns = ctx.turns.slice(commitTurnIdx + 1);
  if (!laterTurns.length) return null;
  for (const t of laterTurns) {
    const days = resolvedDayMentionsInTurn(t.raw, ctx.started, tools.nearestDate, ctx.slot.hour24, tools);
    if (days.some((x) => x.date !== ctx.slot.date)) return 'conflicting_later_date';
    const hrs = clockHourReadingsInTurn(t.raw, tools);
    if (hrs.some((r) => r.offHour || r.hour24 !== ctx.slot.hour24)) return 'conflicting_later_hour';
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

function clockHourReadingsInTurn(raw, tools) {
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
  text.replace(BARE_WORD_CLOCK_RE, (_, w1, w2) => {
    readings.push({ hour24: businessHour(HOUR_WORDS[(w1 || w2).toLowerCase()]), offHour: false });
    return ' ';
  });
  return readings;
}

function turnHourMatches(turn, hour24, tools) {
  const readings = clockHourReadingsInTurn(turn.raw, tools);
  if (!readings.length || readings.some((r) => r.offHour)) return false;
  const distinct = new Set(readings.map((r) => r.hour24));
  return distinct.size === 1 && distinct.has(hour24);
}

function acceptanceAdjacentToCommit(turns, acceptTurns, commitTurns) {
  const commitIdxs = new Set(commitTurns.map((t) => turns.indexOf(t)));
  return acceptTurns.some((t) => {
    const idx = turns.indexOf(t);
    return commitIdxs.has(idx - 1) || commitIdxs.has(idx + 1);
  });
}

function acceptanceBoundToSlot(turns, acceptTurns, commitTurns, hour24, tools) {
  const commitIdxs = new Set(commitTurns.map((t) => turns.indexOf(t)));
  return acceptTurns.some((t) => {
    const idx = turns.indexOf(t);
    if (commitIdxs.has(idx - 1)) return true;
    if (commitIdxs.has(idx + 1)) {
      const prior = turns[idx - 1];
      return turnHourMatches(t, hour24, tools) || (prior && prior.agent && turnHourMatches(prior, hour24, tools));
    }
    return false;
  });
}

function acceptedSlotHourGrounded(ctx, commitTurns, acceptTurns, commitTurnIndex, tools) {
  if (!acceptanceAdjacentToCommit(ctx.turns, acceptTurns, commitTurns)) return 'caller_acceptance_not_of_the_slot';
  const readings = [...new Set([...commitTurns, ...acceptTurns])].flatMap((t) => clockHourReadingsInTurn(t.raw, tools));
  if (readings.some((r) => r.offHour)) return 'hour_ungrounded';
  const distinct = new Set(readings.map((r) => r.hour24));
  if (distinct.size !== 1 || !distinct.has(ctx.slot.hour24)) return 'hour_ungrounded';
  if (!acceptanceBoundToSlot(ctx.turns, acceptTurns, commitTurns, ctx.slot.hour24, tools)) {
    return 'caller_acceptance_not_of_the_slot';
  }
  const laterReadings = ctx.turns.slice(commitTurnIndex + 1).flatMap((t) => clockHourReadingsInTurn(t.raw, tools));
  if (laterReadings.some((r) => r.offHour || r.hour24 !== ctx.slot.hour24)) return 'conflicting_later_hour';
  return null;
}

module.exports = { acceptedSlotDateGrounded, acceptedSlotHourGrounded, hasLaterSlotConflict };
