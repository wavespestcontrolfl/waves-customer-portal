// server/services/customer-messages.js
//
// What the complete sheets show at the top (owner 2026-12-21: "look at it and know what we need to do"): the pests the
// customer reported, one line each with the place, then their recent texts and emails with the full words.
//
// Pure: `entries` are the lines closeout-handoff.js already screened for a technician ({ source, day, ts, text }).
// A pest is read from a text or email only out of a plain statement. A question, a denial or an "all gone" names no
// pest, and every text and email is listed in `messages` whether or not a pest was read from it, so nothing is hidden.
const { pestsIn } = require('./reservice-asks');
const { canonicalCallAreaPart } = require('./completion-comms-context');

const MAX_REPORTED = 6;
const MAX_MESSAGES = 10;
const CALL_REPORT_RE = /^Customer reported (.+)\.$/;
const CALL_ITEM_RE = /^(.+?)(?: \((.+)\))?$/;
// "No more ants", "haven't seen any", "ants are gone": the pest is named but not reported.
const NOT_REPORTED_RE = /\?|\b(?:time flies|no|not|none|never|without|cannot|gone|stopped|cleared|resolved|fewer|less|instead of|\w+n['’]?t)\b/i;
const PLACE_LEAD_RE = /\b(?:in|at|by|near|around|along|under|on|outside|inside|behind|beside|above|below)\s+(?:(?:the|my|our)\s+)?([a-z][a-z ]*)/gi;

const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// The longest run of words after "in the ..." that is a known property area; '' when none is.
function areaAt(words) {
  const parts = words.trim().split(/\s+/).slice(0, 4);
  for (let n = parts.length; n > 0; n -= 1) {
    const area = canonicalCallAreaPart(parts.slice(0, n).join(' '));
    if (area) return area;
  }
  return '';
}

const placesIn = (sentence) => [...new Set([...sentence.matchAll(PLACE_LEAD_RE)].map((match) => areaAt(match[1])).filter(Boolean))];

function reportedInCall(text) {
  const report = text.match(CALL_REPORT_RE);
  if (!report) return [];
  return report[1].split('; ').map((item) => {
    const [, pest, place = ''] = item.match(CALL_ITEM_RE);
    return { pest: capitalize(pest), place: capitalize(place) };
  });
}

function reportedInWords(text) {
  return text.split(/(?<=[.!?])\s+/).filter((sentence) => !NOT_REPORTED_RE.test(sentence)).flatMap((sentence) => {
    const pests = pestsIn(sentence);
    // Two pests in one sentence: which one is in the kitchen is a guess, so no place is given.
    const place = pests.length === 1 ? capitalize(placesIn(sentence).join(', ')) : '';
    return pests.map((pest) => ({ pest, place }));
  });
}

function customerMessagesFrom(entries) {
  const reported = new Map();
  for (const { source, day, text } of entries) {
    const items = source === 'Call' ? reportedInCall(text) : reportedInWords(text);
    for (const item of items) {
      const key = `${item.pest}|${item.place}`.toLowerCase();
      if (!reported.has(key)) reported.set(key, { ...item, source, day });
    }
  }
  // "Ants" says nothing beside "Ants, Yard".
  const withPlace = new Set([...reported.values()].filter((item) => item.place).map((item) => item.pest));
  const shown = [...reported.values()].filter((item) => item.place || !withPlace.has(item.pest));
  // A call has no words of its own to open: one whose pests could not be read is still listed.
  const messages = entries.filter(({ source, text }) => source !== 'Call' || !CALL_REPORT_RE.test(text));
  if (!shown.length && !messages.length) return null;
  return {
    reported: shown.slice(0, MAX_REPORTED),
    messages: messages.slice(0, MAX_MESSAGES).map(({ source, day, text }) => ({ source, day, text })),
  };
}

module.exports = { customerMessagesFrom };
