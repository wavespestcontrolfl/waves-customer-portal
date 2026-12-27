'use strict';

/**
 * The words of every weather warning a technician reads, on the Job tab and on the phone alert (owner 2026-12-26: "shouldn't
 * these have some consistency?"). One order: what is coming and when, then the limit, each its own short sentence.
 *   "70% chance of rain at 5 PM. Needs 4 hours to dry."
 *   "12 mph wind at 2 PM. No spraying above 10 mph."
 */
const { formatETTime, etDateString } = require('../utils/datetime-et');

// "5 PM", "1:30 PM"; "5 PM tomorrow" when it is past the visit's own day.
function hourWords(when, visitStart = null) {
  const at = new Date(when);
  const nextDay = visitStart != null && etDateString(at) !== etDateString(new Date(visitStart));
  return `${formatETTime(at).replace(':00', '')}${nextDay ? ' tomorrow' : ''}`;
}
const rainWords = (chance, at) => `${chance}% chance of rain at ${at}`;
const dryWords = (hours) => `${hours} ${hours === 1 ? 'hour' : 'hours'} to dry`;
const sentence = (text) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

module.exports = { hourWords, rainWords, dryWords, sentence };
