'use strict';

const { cleanSearchInput } = require('./search-query.cjs');

// The day, or run of days, typed in a search box: "last week", "dec 19", "in december", "since 12/1", "dec 1 to dec 15".
// Days are 'YYYY-MM-DD' strings, both ends counted. The caller passes today's Eastern date, so the server and the
// browser read the same words the same way. Weeks start on Monday.

const DAY_MS = 86400000;
const MONTHS = 'january february march april may june july august september october november december'.split(' ');
const WEEKDAYS = 'sunday monday tuesday wednesday thursday friday saturday'.split(' ');
// Also a first name, a last name or a plain word: a month only behind "in", or with a day or a year.
const NAME_MONTHS = new Set(['march', 'april', 'may', 'june', 'august']);
const MONTH = `(${MONTHS.map((month) => (month === 'may' ? month : `${month}|${month.slice(0, 3)}`)).join('|')}|sept)`;
const YEAR = '((?:19|20)\\d\\d)';

const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const ms = (day) => Date.parse(`${day}T00:00:00Z`);
const shift = (day, days) => iso(ms(day) + days * DAY_MS);
const monthIndex = (word) => MONTHS.findIndex((month) => month.slice(0, 3) === word.toLowerCase().slice(0, 3));
const monthRun = (year, index) => ({ from: iso(Date.UTC(year, index, 1)), to: iso(Date.UTC(year, index + 1, 0)) });
const yearRun = (year) => ({ from: `${year}-01-01`, to: `${year}-12-31` });
const oneDay = (day) => ({ from: day, to: day });

// A day that is on the calendar, or null: "2/30" and "13/40" are not dates.
function calendarDay(year, month, date) {
  const day = iso(Date.UTC(year, month - 1, date));
  return day === `${year}-${String(month).padStart(2, '0')}-${String(date).padStart(2, '0')}` ? day : null;
}

// With no year typed: the last time it came round, or with `ahead` (a calendar) the nearest time, past or coming. In a
// range, `after` is the start its end follows, and `before` the end its start comes before.
function yearMeant(month, date, { today, ahead, after, before }) {
  const dayIn = (year) => calendarDay(year, month, date);
  if (after || before) {
    const near = Number((after || before).slice(0, 4));
    const fits = after ? dayIn(near) >= after : dayIn(near) && dayIn(near) <= before;
    return fits ? near : near + (after ? 1 : -1);
  }
  const thisYear = Number(today.slice(0, 4));
  const years = [thisYear, thisYear - 1, ...(ahead ? [thisYear + 1] : [])].filter((year) => dayIn(year) && (ahead || dayIn(year) <= today));
  const away = (year) => Math.abs(ms(dayIn(year)) - ms(today));
  if (ahead) years.sort((a, b) => away(a) - away(b));
  return years[0] ?? thisYear;
}

function dated(month, date, typedYear, when) {
  if (typedYear) return calendarDay(Number(typedYear) + (Number(typedYear) < 100 ? 2000 : 0), month, date);
  return calendarDay(yearMeant(month, date, when), month, date);
}

function monthTyped(word, typedYear, when) {
  const index = monthIndex(word);
  return monthRun(Number(typedYear) || yearMeant(index + 1, 1, when), index);
}

function unitRun(which, unit, today) {
  const back = { last: 1, this: 0, next: -1 }[which];
  const [year, month] = today.split('-').map(Number);
  if (unit === 'year') return yearRun(year - back);
  if (unit === 'month') return monthRun(year, month - 1 - back);
  const monday = shift(today, -((new Date(ms(today)).getUTCDay() + 6) % 7) - 7 * back);
  return { from: monday, to: shift(monday, 6) };
}

// "last friday" is the latest one before today, "next friday" the first one after it. "This friday" is the latest, or
// with `ahead` the coming one, today counted; in a range it is the first on or after the start.
function weekdayRun(which, name, { today: now, ahead, after }) {
  const today = after || now;
  const back = (new Date(ms(today)).getUTCDay() - WEEKDAYS.indexOf(name) + 7) % 7;
  if (which === 'next' || (which === 'this' && ahead)) return oneDay(shift(today, back || which === 'next' ? 7 - back : 0));
  return oneDay(shift(today, -(which === 'last' && back === 0 ? 7 : back)));
}

const DAYS_IN = { day: 1, week: 7, month: 30, year: 365 };

// Only a calendar holds what is coming. Elsewhere "see you tomorrow" is what a message says.
const COMING = /^(tomorrow|next)/i;
const START = /^(in|since|before|after|during) /i;
const PLAIN_MONTHS = MONTHS.filter((month) => !NAME_MONTHS.has(month)).join('|');

// Each way to write a day or a run of days. Of two that start at one place the first wins, so the longer ways stand first.
const WAYS = [
  ['iso', '(\\d{4})-(\\d{1,2})-(\\d{1,2})'],
  ['slashed', '(\\d{1,2})/(\\d{1,2})(?:/(\\d{4}|\\d{2}))?'],
  ['month day', `${MONTH}\\.? (\\d{1,2})(?:st|nd|rd|th)?(?:,? ${YEAR})?`],
  ['month', `${MONTH} ${YEAR}`],
  ['back', "(today|yesterday|tomorrow)(?:'s)?"],
  ['unit', '(this|last|next) (week|month|year)'],
  ['count', '(?:last|past) (\\d{1,3}) (day|week|month|year)s?'],
  ['weekday', `(last|this|next) (${WEEKDAYS.join('|')})`],
  ['month', `(?:in|since|before|after|during) ${MONTH}`],
  ['last month named', `(?:(?:in|since|before|after|during) )?last ${MONTH}`],
  ['month', `(${PLAIN_MONTHS})`],
// A day stands by itself: "invoice_2026-12-01.pdf" is a file.
].map(([kind, way]) => [kind, new RegExp(`(?<![\\p{L}\\p{N}/#$_.@-])${way}(?![\\p{L}\\p{N}/@_-]|\\.[\\p{L}\\p{N}])`, 'iu')]);

// What the typed parts of one way mean: a day, a run of days, or null when it is not on the calendar.
function meaning(kind, [a, b, c], when) {
  const { today } = when;
  switch (kind) {
    case 'iso': return calendarDay(Number(a), Number(b), Number(c));
    case 'slashed': return dated(Number(a), Number(b), c, when);
    case 'month day': return dated(monthIndex(a) + 1, Number(b), c, when);
    case 'month': return monthTyped(a, b, when);
    case 'back': return shift(today, { today: 0, yesterday: -1, tomorrow: 1 }[a]);
    case 'unit': return unitRun(a, b, today);
    case 'count': return { from: shift(today, -a * DAYS_IN[b]), to: today };
    case 'weekday': return weekdayRun(a, b, when);
    // Said in December, "last december" is a year ago.
    default: return monthTyped(a, monthIndex(a) === Number(today.slice(5, 7)) - 1 ? today.slice(0, 4) - 1 : null, { today });
  }
}

// The first day in the text: where it stands and what it means.
function firstRun(text, when) {
  let first = null;
  for (const [kind, pattern] of WAYS) {
    const found = pattern.exec(text);
    if (!found || (!when.ahead && COMING.test(found[0]))) continue;
    const run = meaning(kind, found.slice(1).map((part) => part?.toLowerCase()), when);
    if (!run) continue;
    // "in december 2025" starts at "december", as a way without the "in" does.
    const starts = found.index + (START.exec(found[0])?.[0].length || 0);
    if (!first || starts < first.starts) first = { starts, at: found.index, end: found.index + found[0].length, run: typeof run === 'string' ? oneDay(run) : run };
  }
  return first;
}

const LEAD = /(?:^|\s)(since|after|before|until|from|between|on|in|during)[: ]*$/i;
const THROUGH = /^\s*(?:to|through|thru|until|and|-|–)\s*$/i;

// `last` is the typed end of a range: "since dec 1 until dec 5".
function bounded(word, { from, to }, last = null) {
  if (word === 'since') return { from, to: last };
  if (word === 'after') return { from: shift(to, 1), to: last };
  if (word === 'before') return { from: null, to: shift(from, -1) };
  if (word === 'until') return { from: null, to };
  return { from, to: last || to };
}

// The first day in the text and the end of its range, if one follows. The two share the years nobody typed.
function readRange(text, when) {
  const first = firstRun(text, when);
  if (!first) return {};
  const rest = text.slice(first.end);
  const read = (more) => firstRun(rest, { ...when, ...more });
  const typed = read();
  if (!typed || !THROUGH.test(rest.slice(0, typed.at))) return { first };
  const second = [typed, read({ after: first.run.from })].find((end) => end?.at === typed.at && end.run.to >= first.run.from);
  if (second) return { first, second };
  const earlier = firstRun(text, { ...when, before: typed.run.to });
  return earlier?.at === first.at && typed.run.to >= earlier.run.from ? { first: earlier, second: typed } : { first };
}

// 'invoice since dec 1' -> { from: '2026-12-01', to: null, words: 'invoice' }. No day typed: both null, words as typed.
// `ahead` is for a calendar, where "jan 5" said in December is next week.
function readSearchPeriod(raw, today, { ahead = false } = {}) {
  const when = { today, ahead };
  const typed = cleanSearchInput(raw);
  // Words in quotes are looked for as they stand: "last week" there is no day.
  const text = typed.replace(/"[^"]*"/g, (quoted) => '\u0000'.repeat(quoted.length));
  const { first, second } = readRange(text, when);
  if (!first) return { from: null, to: null, words: typed };
  const before = LEAD.exec(text.slice(0, first.at));
  const lead = before || START.exec(text.slice(first.at, first.end));
  const end = first.end + (second?.end || 0);
  const start = before ? before.index : first.at;
  const words = `${typed.slice(0, start)} ${typed.slice(end)}`.trim().replace(/\s+/g, ' ');
  return { ...bounded(lead?.[1].toLowerCase(), first.run, second?.run.to), words };
}

// For a list that finds "dec 19" by the date its rows show, in any year: only what that cannot find, runs of days
// ("last month", "since dec 1") and days by name ("yesterday"). A day in numbers stays in the words.
function readSearchRun(raw, today) {
  const read = readSearchPeriod(raw, today);
  const inNumbers = read.from && read.from === read.to && !/\b\w+day\b/i.test(raw);
  const { from, to, words } = inNumbers ? { from: null, to: null, words: cleanSearchInput(raw) } : read;
  return { from, to, words: words.replace(/"/g, '') };
}

module.exports = { readSearchPeriod, readSearchRun };
