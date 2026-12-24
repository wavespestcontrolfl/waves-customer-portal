'use strict';

// A day and time said into a date, time or send-time box ("send it Monday at 8 a.m."), read by the same code as a
// spoken Intelligence Bar command (intelligence-bar/voice-words.js). Pure and free: no model, no I/O, Eastern days.
// One value = the box takes it. Several = the person picks. None = `missing` says what to ask for; never a guess.

const { fold, daysIn, timesIn } = require('./intelligence-bar/voice-words');
const { etParts, etDateString, addETDays, validCalendarDate, parseETDateTime } = require('../utils/datetime-et');

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTH_SAID = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b|\d\/\d/;
const YEAR_SAID = /\b20 ?\d\d\b/;
const DAY_OF_MONTH = /\bthe \d{1,2}(?:st|nd|rd|th)\b/;
const WEEKDAY_SAID = new RegExp(`\\b(?:${WEEKDAYS.join('|')})\\b`);
const NEXT_SAID = /\b(?:next|(?:up)?coming)\b/;
const LAST_SAID = /\b(?:last|previous) (?:the )?(?:\d|january|february|march|april|may|june|july|august|september|october|november|december)/;
// A length of time counted from today: "in 2 weeks", "3 days ago". Not the end of "2 or 3 days ago" or "1.5 weeks ago".
const COUNTED = /(?<![\d.]|\d (?:or|to|and) )\b(?:(?:in )?(a|\d{1,3}) (day|week)s? (ago|from (?:now|today))|in (a|\d{1,3}) (day|week)s?)\b/g;
// A length of time still there once the days are read changes them: "in 2 weeks and 1 day", "in a week and a half".
const LENGTH_LEFT = /\b(?:(?:day|week|month|year|hour|minute)s?|fortnight|half)\b/;
const MAX_CHOICES = 4;

const unique = (list) => [...new Set(list)];
const slashed = (date) => { const [y, m, d] = date.split('-'); return `${Number(m)}/${Number(d)}/${y}`; };

// Days counted from today, which the shared reader leaves alone, written as plain dates it reads.
function plainDays(folded, now) {
  const on = (days) => slashed(etDateString(addETDays(now, days)));
  return folded
    .replace(/\byesterday\b/g, () => on(-1))
    .replace(new RegExp(`\\blast (${WEEKDAYS.join('|')})\\b`, 'g'), (m, name) => on(-(((etParts(now).dayOfWeek - WEEKDAYS.indexOf(name) + 6) % 7) + 1)))
    .replace(COUNTED, (m, n1, unit1, way, n2, unit2) => {
      const count = Number((n1 || n2).replace('a', '1'));
      return on(count * ((unit1 || unit2) === 'week' ? 7 : 1) * (way === 'ago' ? -1 : 1));
    });
}

function earlier(date, { years = 0, months = 0 }) {
  const [y, m, d] = date.split('-').map(Number);
  const at = new Date(Date.UTC(y - years, m - 1 - months, 1));
  return validCalendarDate(`${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`) || null;
}

// The shared reader looks ahead only. A plain date box also holds past days: "December 3rd" is the nearer one,
// "the 20th" could be either month.
function withPast(date, folded, { today, max }) {
  if (YEAR_SAID.test(folded) || WEEKDAY_SAID.test(folded) || NEXT_SAID.test(folded)) return [date];
  if (LAST_SAID.test(folded)) return [earlier(date, MONTH_SAID.test(folded) ? { years: 1 } : { months: 1 })].filter(Boolean);
  if (MONTH_SAID.test(folded)) {
    const before = earlier(date, { years: 1 });
    if (!before) return [date];
    const away = (day) => Math.abs(Date.parse(day) - Date.parse(today));
    return max && date > max ? [before] : [away(before) < away(date) ? before : date];
  }
  const before = DAY_OF_MONTH.test(folded) && date !== today ? earlier(date, { months: 1 }) : null;
  return before ? [before, date] : [date];
}

// Words that name no day, or change one in a way not read here, give `days: null`.
function readDays(said, kind, { now, max }) {
  const folded = plainDays(said, now);
  const { days, unsupported, rest } = daysIn(folded, now);
  const counted = said.search(COUNTED) >= 0 && days.length > 1; // "in 2 weeks on Friday" is neither day
  const pastTime = kind !== 'date' && LAST_SAID.test(folded);
  if (unsupported || counted || pastTime || LENGTH_LEFT.test(rest) || days.some((day) => !day.readings.length)) return { days: null, rest };
  const today = etDateString(now);
  const read = (day) => (kind === 'date' ? day.readings.flatMap((date) => withPast(date, folded, { today, max })) : day.readings);
  return { days: days.map((day) => ({ index: day.index, readings: read(day) })), rest };
}

function readClock(rest) {
  const alone = /^\d{1,2}(?: (?:15|30|45))?$/.test(rest.trim());
  const { times, unsupported } = timesIn(alone ? `at ${rest.trim()}` : rest);
  if (unsupported) return [];
  return times.map((time) => ({ index: time.index, readings: time.readings.filter((at) => /^\d\d:\d\d$/.test(at)) })).filter((time) => time.readings.length);
}

// A clock time with no day keeps the day already in the box, else means today.
function daysOrToday(days, { current, now }) {
  if (!days || days.length) return days || [];
  const kept = /^\d{4}-\d\d-\d\d(?=T)/.exec(current || '');
  return [{ index: -1, readings: [kept ? kept[0] : etDateString(now)] }];
}

// Which time goes with which day. One of either goes with all of the other. "Tomorrow at 8 or Monday at 3" is two
// pairs; several of both in any other order is not a reading.
function pairs(days, times) {
  if (days.length < 2 || times.length < 2) return days.flatMap((day) => times.map((time) => [day, time]));
  const order = [...days.map((d) => [d.index, 'd']), ...times.map((t) => [t.index, 't'])].sort((a, b) => a[0] - b[0]).map(([, what]) => what).join('');
  return /^(?:(?:dt)+|(?:td)+)$/.test(order) ? days.map((day, i) => [day, times[i]]) : [];
}

// False for a time the clocks skip in spring: March 14, 2027 has no 2:30 AM.
function onTheClock(value) {
  const { hour, minute } = etParts(parseETDateTime(value));
  return value.endsWith(`T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`);
}

const answer = (values, missing) => (values.length && values.length <= MAX_CHOICES ? { values, missing: null } : { values: [], missing });

/**
 * `kind` is the box: 'date' (YYYY-MM-DD), 'time' (HH:MM) or 'datetime' (YYYY-MM-DDTHH:MM). `min` and `max` are the box's
 * own limits, `current` its value, `future` true when a past time makes no sense (a send time).
 * Returns { values, missing: null | 'day' | 'time' | 'range' }.
 */
function readWhen(words, { kind, min = '', max = '', current = '', future = false } = {}, now = new Date()) {
  const day = readDays(fold(words), kind, { now, max });
  const inRange = (value) => (!min || value >= min) && (!max || value <= max);
  const ranged = (values, missing) => {
    const kept = values.filter(inRange);
    return answer(kept, values.length && !kept.length ? 'range' : missing);
  };
  const readings = (list) => unique((list || []).flatMap((said) => said.readings));
  if (kind === 'date') return ranged(readings(day.days), 'day');
  const times = readClock(day.rest);
  if (!times.length) return { values: [], missing: 'time' };
  if (kind === 'time') return ranged(readings(times), 'time');
  const { hour, minute } = etParts(now);
  const clock = `${etDateString(now)}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const said = unique(pairs(daysOrToday(day.days, { current, now }), times)
    .flatMap(([on, at]) => on.readings.flatMap((date) => at.readings.map((time) => `${date}T${time}`))));
  const values = said.filter(onTheClock);
  if (said.length && !values.length) return { values: [], missing: 'time' };
  const ahead = future ? values.filter((value) => value > clock) : values;
  return values.length && !ahead.length ? { values: [], missing: 'range' } : ranged(ahead, 'day');
}

module.exports = { readWhen };
