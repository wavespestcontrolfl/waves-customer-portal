'use strict';
// ARRIVAL TIME for the texting AI (owner 2027-01-01: "The AI should know how far we're out by the GPS", "it could use the drive time to
// the next customer ... our average time spent at each service"). GATE_SMS_ARRIVAL_TIME.
//
// Before the technician is on the way there is no LIVE ETA. The Board already works the rest of the day out (scheduling/live-arrivals.js:
// the truck, the work left where they are, our minutes for each service, the drives between). This turns one stop of it into ONE finished
// sentence the model copies word for word, beside ROUTE STATUS and only where that gives a sentence. A clock time, not "in 45 minutes":
// it stays true while the draft waits for a person. It is worked out again at the send.
const logger = require('./logger');
const { gateEnvValue } = require('../config/feature-gates');
const { minutesToHHMM } = require('./scheduling/window-rules');
const { formatSmsTime } = require('../utils/sms-time-format');

// The drafter's prompt rule, '' while the gate is off.
const CLAUSE = ' When TODAY\'s visit line carries ARRIVAL TIME and the customer asks when we will be there, how far out we are or whether we are still coming, answer with that one sentence, copied word for word, and give no other arrival time. It is the one arrival time you may give without a LIVE ETA. ROUTE STATUS may follow it.';
const arrivalTimeClause = () => (gateEnvValue('GATE_SMS_ARRIVAL_TIME') ? CLAUSE : '');

const FACT_RE = /ARRIVAL TIME \(copy word for word\): "([^"\n]+)"/g;
// Any other time of day beside ours, however it is worded ("Our ETA is 2:15", "expect us at two"). A range is a booked window, not an arrival.
const HOUR = '(?:\\d{1,2}(?::\\d{2})?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?!\\d)';
const AM_PM = '(?:\\s*[ap]\\.?m\\b\\.?)';
const RANGE_RE = new RegExp(`\\b${HOUR}${AM_PM}?\\s*(?:-|–|—|to|and|until)\\s*${HOUR}${AM_PM}?`, 'gi');
const UNIT = '(?:hours?|hrs?|minutes?|mins?|days?|weeks?|months?|stops?|visits?|percent|feet|ft)';
const OWN_TIME_RE = new RegExp(`\\b${HOUR}${AM_PM}|\\b\\d{1,2}:\\d{2}\\b|o['’]?clock|\\b(?:noon|midday|half past|quarter (?:past|to|after))\\b`
  + `|\\b(?:around|about|by|at|before|after|until|eta(?: is|:)?)\\s+${HOUR}\\b(?!\\s*(?:%|${UNIT}\\b))`, 'i');
// How far the time may move between the draft and the send.
const MAX_SHIFT_MIN = 15;

// To 5 minutes for the next stop and the one after, to 15 with more stops between. Never earlier than worked out.
function arrivalSentence(minute, stopsAhead) {
  const step = stopsAhead > 1 ? 15 : 5;
  const rounded = Math.ceil(minute / step) * step;
  return rounded < 24 * 60 ? `We should be there around ${formatSmsTime(minutesToHHMM(rounded))}.` : null;
}

// { sentence, minute } for the stop of a ROUTE STATUS fact, or null. THROWS when the day cannot be read.
async function currentArrival(dbh, { stop, stopsAhead, memberIds }) {
  if (!gateEnvValue('GATE_SMS_ARRIVAL_TIME')) return null;
  const minute = await require('./scheduling/live-arrivals').arrivalMinuteOf({ conn: dbh, technicianId: stop.technicianId, visitIds: memberIds });
  const sentence = minute == null ? null : arrivalSentence(minute, stopsAhead);
  return sentence && { sentence, minute };
}

// Drafting side: a day that cannot be read is no arrival time.
async function arrivalFactFor(dbh, status) {
  try {
    return await currentArrival(dbh, status);
  } catch (err) {
    logger.warn(`[sms-arrival-time] arrival not worked out for technician ${status.stop.technicianId}: ${err.message}`);
    return null;
  }
}

const givesOwnTime = (reply, sentences) => OWN_TIME_RE.test(sentences.reduce((text, sentence) => text.split(sentence).join(' '), String(reply || '')).replace(RANGE_RE, ' '));

function arrivalDraftViolation(reply, factsBlock) {
  const sentences = [...String(factsBlock || '').matchAll(FACT_RE)].map((match) => match[1]);
  return sentences.length && givesOwnTime(reply, sentences)
    ? 'the reply gives an arrival time without copying the ARRIVAL TIME sentence word for word: copy that exact sentence, or give no time'
    : null;
}

// Auto-send's question: the sentence, or any time of day in a reply written beside one.
function givesArrivalTime(liveEtaSnapshot, body) {
  const sentences = (liveEtaSnapshot?.routeStatus || []).filter((entry) => entry.arrival).map((entry) => entry.arrival.sentence);
  return sentences.length > 0 && (sentences.some((sentence) => String(body || '').includes(sentence)) || givesOwnTime(body, sentences));
}

// A copied sentence still holds when the day, worked out again, lands near it. Null, or why the send is refused.
function arrivalChanged(drafted, now) {
  return now && Math.abs(now.minute - drafted.minute) <= MAX_SHIFT_MIN ? null : 'arrival_time_changed';
}

module.exports = { arrivalTimeClause, arrivalSentence, currentArrival, arrivalFactFor, arrivalDraftViolation, arrivalChanged, givesArrivalTime };
