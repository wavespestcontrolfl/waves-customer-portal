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
const LAST_SAID = /\b(?:last|previous|prior|past) (?:the )?(?:\d|january|february|march|april|may|june|july|august|september|october|november|december)/;
// A length of time counted from today: "in 2 weeks", "3 days ago". Not the end of "2 or 3 days ago" or "1.5 weeks ago".
const COUNTED = /(?<![\d.]|\d (?:or|to|and) )\b(?:(?:in )?(a|\d{1,3}) (day|week)s? (ago|from (?:now|today))|in (a|\d{1,3}) (day|week)s?)\b/g;
// The words that may stand around a day and time without changing them. Anything else left once those are read ("not",
// "half", "Christmas", "of next May", a stray number) could change them, so nothing is filled in.
const AROUND = new Set(("hey hi hello ok okay so um uh well please thanks thank can could would will you we i i'd i'll i'm us want like need to let let's me my go ahead and just then "
  + "send sent sending schedule scheduled set make move change switch put start starting do be is it it's its this that these the a an them him her out text texts message messages "
  + "reminder email visit appointment service job call customer customers one for at on in or no yes yeah actually sorry wait how about around exactly sharp eastern time date coming upcoming "
  + "morning afternoon use pick choose enter select say").split(' '));
// "3 pm in the morning": the shared reader takes the "pm" and drops the rest.
const HALVES_DISAGREE = /\b(?:am(?: in the| on)?\s+afternoon|pm(?: in the| on)?\s+morning|afternoon(?: at| around| about)?\s+\d[\d: ]*am|morning(?: at| around| about)?\s+\d[\d: ]*pm)\b/;
const MAX_CHOICES = 4;

const unique = (list) => [...new Set(list)];
const slashed = (date) => { const [y, m, d] = date.split('-'); return `${Number(m)}/${Number(d)}/${y}`; };

// Days counted from today, which the shared reader leaves alone, written as plain dates it reads.
function plainDays(folded, now) {
  const on = (days) => slashed(etDateString(addETDays(now, days)));
  return folded
    .replace(/\byesterday\b/g, () => on(-1))
    .replace(new RegExp(`\\b(?:last|previous|prior|past) (${WEEKDAYS.join('|')})\\b`, 'g'), (m, name) => on(-(((etParts(now).dayOfWeek - WEEKDAYS.indexOf(name) + 6) % 7) + 1)))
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
// "the 20th" could be either month. `said` is this one day's own words, so a year or a "last" said with another day
// leaves it alone.
function withPast(date, said, { today, min, max }) {
  if (YEAR_SAID.test(said) || WEEKDAY_SAID.test(said) || NEXT_SAID.test(said)) return [date];
  if (LAST_SAID.test(said)) return [earlier(date, MONTH_SAID.test(said) ? { years: 1 } : { months: 1 })].filter(Boolean);
  if (MONTH_SAID.test(said)) {
    const away = (day) => Math.abs(Date.parse(day) - Date.parse(today));
    const nearest = [earlier(date, { years: 1 }), date].filter(Boolean).sort((a, b) => away(a) - away(b));
    return [nearest.find((day) => (!min || day >= min) && (!max || day <= max)) || nearest[0]];
  }
  const before = DAY_OF_MONTH.test(said) && date !== today ? earlier(date, { months: 1 }) : null;
  return before ? [before, date] : [date];
}

// One day's own words, with the "last" or "upcoming" in front of it.
const ownWords = (folded, day) => /(?:[a-z]+ (?:the )?)?$/.exec(folded.slice(0, day.index))[0] + folded.slice(day.index, day.end);

// True when a word is left that is part of no day or clock time read and is not a plain one. "Last" belongs to its date.
function wordLeft(folded, rest, times) {
  const left = times.reduce((words, { index, end }) => words.slice(0, index) + ' '.repeat(end - index) + words.slice(end), rest);
  return (LAST_SAID.test(folded) ? left.replace(/\b(?:last|previous|prior|past)\b/, '') : left).split(/\s+/).some((word) => word && !AROUND.has(word));
}

// Words that name no day, or change one in a way not read here, give `days: null`.
function readDays(said, kind, { now, min, max }) {
  const folded = plainDays(said, now);
  const { days, unsupported, rest } = daysIn(folded, now);
  const counted = said.search(COUNTED) >= 0 && days.length > 1; // "in 2 weeks on Friday" is neither day
  const pastTime = kind !== 'date' && LAST_SAID.test(folded);
  if (unsupported || counted || pastTime || days.some((day) => !day.readings.length)) return { days: null, folded, rest };
  const today = etDateString(now);
  const read = (day) => (kind === 'date' ? day.readings.flatMap((date) => withPast(date, ownWords(folded, day), { today, min, max })) : day.readings);
  return { days: days.map((day) => ({ index: day.index, readings: read(day) })), folded, rest };
}

// `unread` = a word left over that could change the day or the time.
function readClock({ folded, rest }, kind) {
  const alone = kind !== 'date' && /^\d{1,2}(?: (?:15|30|45))?$/.test(rest.trim());
  const said = alone ? `at ${rest.trim()}` : rest;
  const { times, unsupported } = timesIn(said);
  const read = times.map((time) => ({ index: time.index, readings: time.readings.filter((at) => /^\d\d:\d\d$/.test(at)) }));
  return { times: unsupported || HALVES_DISAGREE.test(said) || read.some((time) => !time.readings.length) ? [] : read, unread: wordLeft(folded, said, times) };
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

function readMoments(days, times, { current, future, now }) {
  const { hour, minute } = etParts(now);
  const clock = `${etDateString(now)}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const spoken = unique(pairs(daysOrToday(days, { current, now }), times)
    .flatMap(([on, at]) => on.readings.flatMap((date) => at.readings.map((time) => `${date}T${time}`))));
  const values = spoken.filter(onTheClock);
  if (spoken.length && !values.length) return { values: [], missing: 'time' };
  const ahead = future ? values.filter((value) => value > clock) : values;
  return { values: ahead, missing: values.length && !ahead.length ? 'range' : null };
}

/**
 * `kind` is the box: 'date' (YYYY-MM-DD), 'time' (HH:MM) or 'datetime' (YYYY-MM-DDTHH:MM). `min` and `max` are the box's
 * own limits, `current` its value, `future` true when a past time makes no sense (a send time).
 * Returns { values, missing: null | 'day' | 'time' | 'range' }.
 */
function readWhen(words, { kind, min = '', max = '', current = '', future = false } = {}, now = new Date()) {
  const day = readDays(fold(words), kind, { now, min, max });
  const inRange = (value) => (!min || value >= min) && (!max || value <= max);
  const ranged = (values, missing) => {
    const kept = values.filter(inRange);
    return answer(kept, values.length && !kept.length ? 'range' : missing);
  };
  const readings = (list) => unique((list || []).flatMap((said) => said.readings));
  const { times, unread } = readClock(day, kind);
  if (kind === 'date') return ranged(unread ? [] : readings(day.days), 'day');
  if (!times.length) return { values: [], missing: 'time' };
  if (kind === 'time') return ranged(unread ? [] : readings(times), 'time');
  const { values, missing } = readMoments(unread ? null : day.days, times, { current, future, now });
  return missing ? { values, missing } : ranged(values, 'day');
}

module.exports = { readWhen };
