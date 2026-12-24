'use strict';

// A day and time said into a date, time or send-time box ("send it Monday at 8 a.m."), read by the same code as a
// spoken Intelligence Bar command (intelligence-bar/voice-words.js). Pure and free: no model, no I/O, Eastern days.
// One value = the box takes it. Several = the person picks. None = `missing` says what to ask for; never a guess.

const { fold, daysIn, timesIn } = require('./intelligence-bar/voice-words');
const { etParts, etDateString, addETDays, validCalendarDate } = require('../utils/datetime-et');

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTH_SAID = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b|\d\/\d/;
const YEAR_SAID = /\b20 ?\d\d\b/;
const DAY_OF_MONTH = /\bthe \d{1,2}(?:st|nd|rd|th)\b/;
const WEEKDAY_SAID = new RegExp(`\\b(?:${WEEKDAYS.join('|')})\\b`);
const MAX_CHOICES = 4;

const unique = (list) => [...new Set(list)];
const slashed = (date) => { const [y, m, d] = date.split('-'); return `${Number(m)}/${Number(d)}/${y}`; };

// Days counted from today, which the shared reader leaves alone, written as plain dates it reads.
function plainDays(folded, now) {
  const on = (days) => slashed(etDateString(addETDays(now, days)));
  return folded
    .replace(/\byesterday\b/g, () => on(-1))
    .replace(new RegExp(`\\blast (${WEEKDAYS.join('|')})\\b`, 'g'), (m, name) => on(-(((etParts(now).dayOfWeek - WEEKDAYS.indexOf(name) + 6) % 7) + 1)))
    .replace(/\b(?:in )?(a|\d{1,3}) (day|week)s? (ago|from (?:now|today))\b/g, (m, n, unit, way) => on((n === 'a' ? 1 : Number(n)) * (unit === 'week' ? 7 : 1) * (way === 'ago' ? -1 : 1)))
    .replace(/\bin (a|\d{1,3}) (day|week)s?\b/g, (m, n, unit) => on((n === 'a' ? 1 : Number(n)) * (unit === 'week' ? 7 : 1)));
}

function earlier(date, { years = 0, months = 0 }) {
  const [y, m, d] = date.split('-').map(Number);
  const at = new Date(Date.UTC(y - years, m - 1 - months, 1));
  return validCalendarDate(`${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`) || null;
}

// The shared reader looks ahead only. A plain date box also holds past days: "December 3rd" is the nearer one,
// "the 20th" could be either month.
function withPast(date, folded, { today, max }) {
  if (YEAR_SAID.test(folded) || WEEKDAY_SAID.test(folded)) return [date];
  if (MONTH_SAID.test(folded)) {
    const before = earlier(date, { years: 1 });
    if (!before) return [date];
    const away = (day) => Math.abs(Date.parse(day) - Date.parse(today));
    return max && date > max ? [before] : [away(before) < away(date) ? before : date];
  }
  const before = DAY_OF_MONTH.test(folded) && date !== today ? earlier(date, { months: 1 }) : null;
  return before ? [before, date] : [date];
}

function readDays(folded, kind, { now, max }) {
  const { days, unsupported, rest } = daysIn(folded, now);
  if (unsupported) return { dates: null, rest };
  const today = etDateString(now);
  const dates = days.flatMap((day) => day.readings);
  return { dates: unique(kind === 'date' ? dates.flatMap((date) => withPast(date, folded, { today, max })) : dates), said: days.length > 0, rest };
}

function readClock(rest) {
  const alone = /^\d{1,2}(?: (?:15|30|45))?$/.test(rest.trim());
  const { times, unsupported } = timesIn(alone ? `at ${rest.trim()}` : rest);
  if (unsupported) return [];
  return unique(times.flatMap((time) => time.readings)).filter((time) => /^\d\d:\d\d$/.test(time));
}

// A clock time with no day keeps the day already in the box, else means today.
function daysOrToday({ dates, said }, { current, now }) {
  if (!dates || said) return dates || [];
  const kept = /^\d{4}-\d\d-\d\d(?=T)/.exec(current || '');
  return [kept ? kept[0] : etDateString(now)];
}

const answer = (values, missing) => (values.length && values.length <= MAX_CHOICES ? { values, missing: null } : { values: [], missing });

/**
 * `kind` is the box: 'date' (YYYY-MM-DD), 'time' (HH:MM) or 'datetime' (YYYY-MM-DDTHH:MM). `min` and `max` are the box's
 * own limits, `current` its value, `future` true when a past time makes no sense (a send time).
 * Returns { values, missing: null | 'day' | 'time' | 'range' }.
 */
function readWhen(words, { kind, min = '', max = '', current = '', future = false } = {}, now = new Date()) {
  const folded = plainDays(fold(words), now);
  const day = readDays(folded, kind, { now, max });
  const inRange = (value) => (!min || value >= min) && (!max || value <= max);
  const ranged = (values, missing) => {
    const kept = values.filter(inRange);
    return answer(kept, values.length && !kept.length ? 'range' : missing);
  };
  if (kind === 'date') return ranged(day.dates || [], 'day');
  const times = readClock(day.rest);
  if (!times.length) return { values: [], missing: 'time' };
  if (kind === 'time') return ranged(times, 'time');
  const { hour, minute } = etParts(now);
  const clock = `${etDateString(now)}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const values = daysOrToday(day, { current, now }).flatMap((date) => times.map((time) => `${date}T${time}`));
  const ahead = future ? values.filter((value) => value > clock) : values;
  return values.length && !ahead.length ? { values: [], missing: 'range' } : ranged(ahead, 'day');
}

module.exports = { readWhen };
