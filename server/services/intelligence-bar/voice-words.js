'use strict';

// What a spoken command says, read by code and not by a model: its days, clock times, numbers, dollar amounts and
// codes (voice-fast.js compares them with the model's reading; a difference is a question, never a card).
// Pure: no I/O. Days are Eastern calendar days (YYYY-MM-DD).
// It reads the common ways to say a value, not every way. Each kind of value has a closed list of words that change it
// and are not read here ("in two weeks", "after 3", "two thousand", "ten percent"): one of those left over is
// `unsupported` (numberNotRead() for a plain number), and today's path takes the command. Never a partial value.

const { etParts, etDateString, addETDays, validCalendarDate } = require('../../utils/datetime-et');
const { normalizeSpokenMoney } = require('../../utils/spoken-money');

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh',
  'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth'];
const VALUE = new Map([...ONES.map((w, i) => [w, i]), ...TENS.map((w, i) => [w, 20 + i * 10])]);
const ORDINAL = new Map([...ORDINALS.map((w, i) => [w, i + 1]), ['thirtieth', 30]]);
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// The days people name instead of a date.
const HOLIDAYS = { 'c after': 'december 26th', 'c eve': 'december 24th', 'c day': 'december 25th', 'n eve': 'december 31st', 'n day': 'january 1st' };
const WEEKDAY = `(${WEEKDAYS.join('|')})`;
const MONTH = `(${MONTHS.join('|')})`;
// "this one", "the one", "one of": the word is not the number 1.
const ONE_IS_PRONOUN = new Set(['this', 'that', 'the', 'which', 'no', 'each', 'every', 'another', 'any', 'next', 'last', 'first', 'other']);

const isPronoun = (tokens, i) => tokens[i] === 'one' && tokens[i + 1] !== "o'clock" && (ONE_IS_PRONOUN.has(tokens[i - 1]) || tokens[i + 1] === 'of');

// One number said in words, from tokens[i]: { value, used } or null. "forty nine" = 49, "a hundred and five" = 105.
function numberAt(tokens, i) {
  const small = (k) => {
    const v = VALUE.get(tokens[k]);
    if (v === undefined) return null;
    const unit = VALUE.get(tokens[k + 1]);
    return v >= 20 && unit >= 1 && unit <= 9 ? { value: v + unit, used: 2 } : { value: v, used: 1 };
  };
  const head = tokens[i] === 'a' && tokens[i + 1] === 'hundred' ? { value: 1, used: 1 } : small(i);
  if (!head) return null;
  if (tokens[i + head.used] !== 'hundred') return head;
  const at = i + head.used + 1;
  const skip = tokens[at] === 'and' ? 1 : 0;
  const rest = small(at + skip);
  return rest ? { value: head.value * 100 + rest.value, used: head.used + 1 + skip + rest.used } : { value: head.value * 100, used: head.used + 1 };
}

function ordinalAt(tokens, i) {
  const tens = VALUE.get(tokens[i]);
  if (tens >= 20 && ORDINAL.get(tokens[i + 1]) <= 9) return { value: tens + ORDINAL.get(tokens[i + 1]), used: 2 };
  const named = tokens[i - 1] === 'the' || MONTHS.includes(tokens[i - 1]);
  return named && ORDINAL.has(tokens[i]) ? { value: ORDINAL.get(tokens[i]), used: 1 } : null;
}

// "Oh" is a zero inside digits ("four oh five") and at the start of a code ("the code is oh oh five nine").
function isZero(tokens, i, before) {
  if (tokens[i] !== 'oh') return false;
  if (/^\d+$/.test(before || '')) return true;
  const next = tokens.slice(i).find((token) => token !== 'oh') || '';
  return ['is', 'to', 'as', 'code'].includes(tokens[i - 1]) && (VALUE.has(next) || /^\d/.test(next));
}

/** The words in lower case with every spoken number in digits: "At Three Thirty, Dec. 24th" -> "at 3 30 december 24th". */
function fold(words) {
  const tokens = String(words || '').toLowerCase().replace(/[’‘]/g, "'").replace(/\b(?:the )?day after christmas\b(?! [de])/g, HOLIDAYS['c after'])
    .replace(/\b(christmas|new year'?s) (eve|day)\b|\b(?<=(?:on|for|to) )christmas\b(?! [a-z])/g, (m, feast = 'christmas', which = 'day') => HOLIDAYS[`${feast[0]} ${which}`])
    .replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/(?<!\d)\.(?=\d)/g, '0.').replace(/(^|[\s$])-(?=\$?\d)/g, '$1 minus ').replace(/\b([ap])\s?\.?\s?m\b\.?/g, ' $1m').replace(/\bo'? ?clock\b/g, "o'clock")
    .replace(/\b(today|tomorrow)s\b/g, '$1').replace(/\b((?:mon|tues|wednes|thurs|fri|satur|sun)day)s (?=(?:[a-z]+ ){0,2}(?:visit|appointment|stop|service|job)\b)/g, '$1 ')
    .replace(/([a-z])-(?=[a-z])/g, '$1 ').replace(/[^a-z0-9$.:/#*%' ]/g, ' ').replace(/\.(?!\d)/g, ' ')
    .replace(/\b(jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)(?= +(?:the +)?(?:\d|[a-z]+(?:th|st|nd|rd|ty)\b))/g, (m) => MONTHS.find((name) => name.startsWith(m.slice(0, 3))))
    .split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < tokens.length;) {
    const pronoun = isPronoun(tokens, i);
    const ordinal = pronoun ? null : ordinalAt(tokens, i);
    const number = pronoun || ordinal ? null : numberAt(tokens, i);
    if (ordinal) out.push(`${ordinal.value}th`);
    else if (number) out.push(String(number.value));
    else out.push(isZero(tokens, i, out[out.length - 1]) ? '0' : tokens[i]);
    i += ordinal?.used || number?.used || 1;
  }
  // "Two point oh five", "point five".
  return out.join(' ').replace(/(?:\b(\d+) |(?<!\b(?:this|that) ))\bpoint (\d{2,}|(?:\d|oh)(?: (?:\d|oh))*)\b/g, (m, whole = '0', part) => `${whole}.${part.replace(/oh/g, '0').replace(/ /g, '')}`)
    .replace(/\b(\d+) and a half\b/g, '$1.5')
    .replace(/\bhalf an? (?=[a-z])/g, '0.5 ').replace(/\bthis (?=(?:morning|afternoon)\b)/g, 'today ')
    .replace(/\b([4-9])((?::| )\d\d)?(?: o'clock)? in the evening\b/g, '$1$2 pm');
}

// A year in digits or as it is said: "2028", "twenty twenty eight".
const YEAR = '(20\\d\\d|20 [23]\\d)';

// Every reading of a weekday. "Thursday" said on a Thursday, and "next Thursday" while one is still ahead this week,
// have two; the first is always the owner's rule (2026-11-06: "next" is the first one after today).
function weekdayReadings(now, name, word) {
  const today = etParts(now).dayOfWeek;
  const ahead = (WEEKDAYS.indexOf(name) - today + 7) % 7;
  if (word === 'next') {
    const stillThisWeek = ahead > 0 && today !== 0 && (today + ahead <= 7);
    return stillThisWeek ? [etDateString(addETDays(now, ahead)), etDateString(addETDays(now, ahead + 7))] : [etDateString(addETDays(now, ahead || 7))];
  }
  if (ahead === 0) return word ? [etDateString(addETDays(now, 0))] : [etDateString(addETDays(now, 0)), etDateString(addETDays(now, 7))];
  return [etDateString(addETDays(now, ahead))];
}

// Month 1-12 and a day, no year said = the next time that day comes. Null when there is no such day.
function monthDay(now, month, day, year) {
  const at = (y) => validCalendarDate(`${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`) || null;
  if (year) return at(year.replace(' ', ''));
  const { year: current } = etParts(now);
  const here = at(current);
  return here && here >= etDateString(now) ? here : at(current + 1);
}

function dayOfMonth(now, day) {
  const { year, month } = etParts(now);
  for (let k = 0; k < 3; k += 1) {
    const at = new Date(Date.UTC(year, month - 1 + k, 1));
    const date = validCalendarDate(`${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
    if (date && date >= etDateString(now)) return date;
  }
  return null;
}

// "Monday next week", "next week on Friday": the week after this one, Monday to Saturday. A Sunday can belong to either week.
function nextWeek(now, name) {
  const today = etParts(now).dayOfWeek;
  return today === 0 || name === 'sunday' ? [] : [etDateString(addETDays(now, WEEKDAYS.indexOf(name) - today + 7))];
}

const weekdayOf = (date) => WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
// "Thursday the 24th": the weekday must be right, else the phrase names no day.
const checked = (date, weekday) => (date && (!weekday || weekdayOf(date) === weekday) ? [date] : []);

const DAY_FORMS = [
  [new RegExp(`\\b(?:(?:this|next|coming) )?(?:${WEEKDAY} )?(?:the )?${MONTH} (?:the )?(\\d{1,2})(?:st|nd|rd|th)?(?: ${YEAR})?\\b(?![:/.])`, 'g'),
    (m, now) => checked(monthDay(now, MONTHS.indexOf(m[2]) + 1, Number(m[3]), m[4]), m[1])],
  [new RegExp(`\\b(?:(?:this|next) )?(?:${WEEKDAY} )?(?:the )?(\\d{1,2})(?:st|nd|rd|th)?(?: of)? ${MONTH}(?: ${YEAR})?\\b`, 'g'),
    (m, now) => checked(monthDay(now, MONTHS.indexOf(m[3]) + 1, Number(m[2]), m[4]), m[1])],
  [new RegExp(`\\b(?:${WEEKDAY} )?(\\d{1,2})/(\\d{1,2})(?:/(20\\d\\d))?\\b`, 'g'), (m, now) => checked(monthDay(now, Number(m[2]), Number(m[3]), m[4]), m[1])],
  [new RegExp(`\\b(?:(?:this|next) )?${WEEKDAY} the (\\d{1,2})(?:st|nd|rd|th)\\b`, 'g'), (m, now) => checked(dayOfMonth(now, Number(m[2])), m[1])],
  [/\bthe (\d{1,2})(?:st|nd|rd|th)\b(?! (?:street|avenue|ave|st|place|terrace|court|drive|floor))/g, (m, now) => checked(dayOfMonth(now, Number(m[1])))],
  [new RegExp(`\\b${WEEKDAY} (?:of )?next week\\b`, 'g'), (m, now) => nextWeek(now, m[1])],
  [new RegExp(`\\bnext week (?:on )?${WEEKDAY}\\b(?! the\\b)`, 'g'), (m, now) => nextWeek(now, m[1])],
  [/\bday after tomorrow\b/g, (m, now) => [etDateString(addETDays(now, 2))]],
  [/\btomorrow\b/g, (m, now) => [etDateString(addETDays(now, 1))]],
  [/\btoday\b/g, (m, now) => [etDateString(addETDays(now, 0))]],
  [new RegExp(`\\b(?:(this|next)(?: coming)? |(coming) )?${WEEKDAY}\\b`, 'g'), (m, now) => weekdayReadings(now, m[3], m[1] || m[2])],
];
const DAY_NOT_READ = new RegExp('\\b(?:yesterday|tonight|last (?:week|month|' + WEEKDAYS.join('|') + ')|weekend|(?:next|this|following|every) (?:week|month|year)|'
  + 'weeks? (?:from|after)|(?:in|within|for|by) (?:a|an|a couple(?: of)?|a few|\\d+) (?:days?|weeks?|months?|hours?|minutes?)|(?:end|beginning|start|middle) of (?:the|next|this) (?:week|month)|'
  + 'later|sooner|earlier)\\b|'
  // "5 january 11 30": the 5th at 11:30, or 5 o'clock on the 11th.
  + '\\b\\d{1,2} ' + MONTH + ' \\d{1,2}\\b(?![:/.])|'
  + `\\b(?:january|february|april|june|july|august|september|october|november|december)\\b(?! (?:the )?\\d)(?<!\\d(?:st|nd|rd|th)?(?: of)? (?:january|february|april|june|july|august|september|october|november|december))`);
// "The day before tomorrow", "Wednesday after next", "by Friday": a word right beside a day that makes it another one.
const BEFORE_A_DAY = /\b(?:before|after|by|since|between|past|not|except|following)(?: the)? +$/;
// The same for a piece of the date that was not read: the year of "12/24/28".
const AFTER_A_DAY = /^(?: +(?:before|after|or (?:later|after|so)|onwards?|week)\b|\/)/;

/** { days: [{ index, end, readings: [date] }], unsupported, rest } from folded words. `rest` has every day blanked out. */
function daysIn(folded, now = new Date()) {
  const days = [];
  let rest = folded;
  for (const [form, read] of DAY_FORMS) {
    rest = rest.replace(form, (...args) => {
      const groups = args.slice(0, args.findIndex((a, i) => i > 0 && typeof a === 'number'));
      const index = args[groups.length];
      days.push({ index, end: index + args[0].length, readings: read(groups, now) });
      return ' '.repeat(args[0].length);
    });
  }
  days.sort((a, b) => a.index - b.index);
  const changed = days.some((d) => BEFORE_A_DAY.test(folded.slice(0, d.index)) || AFTER_A_DAY.test(folded.slice(d.end)));
  // "Monday next week" was read whole; every other "next week" was not.
  const left = days.filter((d) => /\bnext week\b/.test(folded.slice(d.index, d.end))).reduce((text, d) => text.slice(0, d.index) + ' '.repeat(d.end - d.index) + text.slice(d.end), folded);
  return { days, unsupported: changed || DAY_NOT_READ.test(left), rest };
}

const NOT_A_CLOCK = '(?! ?(?:\\d|[./:%]\\d|st\\b|nd\\b|rd\\b|th\\b|%|dollars?|bucks?|cents?|gallons?|gal\\b|ounces?|oz\\b|pounds?|lbs?|quarts?|bags?|bottles?|visits?|stops?|dogs?|cats?|days?|weeks?|months?|hours?|minutes?|times?|of\\b))';
const CLOCK_FORMS = [
  /\b(\d{1,2})(?::(\d{2})| (\d{2}))? ?(am|pm|o'clock)\b/g,
  /\b(\d{1,2})(\d{2}) ?(am|pm)\b/g,
  /\b(\d{1,2}):(\d{2})\b/g,
  /\b(\d{1,2})(?: (15|30|45))?(?= (?:in the (?:morning|afternoon)|on)\b)/g,
  new RegExp(`(?<=\\b(?:at|around|about|to|for|from|instead of|rather than|[ap]m not) )(\\d{1,2})(?: (15|30|45))?\\b${NOT_A_CLOCK}`, 'g'),
];
// "It's ten thirty Friday": an hour and a quarter hour side by side, with nothing counted after them.
const BARE_HALF_HOUR = new RegExp(`\\b(\\d{1,2}) (15|30|45)\\b${NOT_A_CLOCK}`, 'g');
// "Ten to three" is 2:50, unless it is a move "from ten to three" or of "the ten to three".
const CLOCK_NOT_READ = /(?<!\b(?:from|the) )\b(?:5|10|20|25)(?: minutes?)? (?:to|of|before) \d{1,2}\b|\b(?:between \d|(?:after|before|by|until|till|past) (?:\d|noon|lunch)|\d ?(?:am|pm)? or \d|midnight|midday|evening|night|tonight|breakfast|lunch|dinner|sunrise|sunset|first thing|end of the day|quarter|half past|asap|early|late)\b/;

const hhmm = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

// Every reading of a clock time. Visits run in the day, so 8 to 11 is the morning and 12 to 5 the afternoon;
// 6 and 7 with nothing else said could be either.
function clockReadings(hour, minute, half) {
  if (hour > 23 || minute > 59) return [];
  if (hour > 12 || hour === 0) return half ? [] : [hhmm(hour, minute)];
  if (half) return [hhmm((hour % 12) + (half === 'pm' ? 12 : 0), minute)];
  if (hour === 6 || hour === 7) return [hhmm(hour, minute), hhmm(hour + 12, minute)];
  return [hhmm(hour >= 1 && hour <= 5 ? hour + 12 : hour, minute)];
}

// "Nine in the morning", "tomorrow morning at nine": the half of the day said with this one clock time.
const SAID_AFTER = /^(?: in the| on)?\s+(morning|afternoon)\b/;
const SAID_BEFORE = /\b(morning|afternoon)(?: at| around| about)?\s+$/;
function halfSaid(rest, index, end) {
  const after = SAID_AFTER.exec(rest.slice(end));
  if (after) return { word: after[1], at: end + after[0].length - after[1].length };
  const before = SAID_BEFORE.exec(rest.slice(0, index));
  return before ? { word: before[1], at: before.index } : null;
}

/** { times: [{ index, end, readings: ['15:00'] }], unsupported } from folded words with the days blanked out (daysIn().rest). */
function timesIn(rest) {
  const times = [];
  const parts = [...rest.matchAll(/\b(morning|afternoon)\b/g)];
  const used = new Set();
  let left = rest;
  const take = (form, read) => {
    left = left.replace(form, (...args) => {
      const groups = args.slice(0, args.findIndex((a, i) => i > 0 && typeof a === 'number'));
      const index = args[groups.length];
      times.push({ index, end: index + args[0].length, readings: read(groups, index, index + args[0].length) });
      return ' '.repeat(args[0].length);
    });
  };
  const clock = (hour, minute, word, index, end) => {
    const near = halfSaid(rest, index, end);
    if (near) used.add(near.at);
    const half = word === 'am' || word === 'pm' ? word : near && (near.word === 'morning' ? 'am' : 'pm');
    return clockReadings(Number(hour), Number(minute || 0), half);
  };
  take(CLOCK_FORMS[0], (m, ...at) => clock(m[1], m[2] || m[3], m[4], ...at));
  take(CLOCK_FORMS[1], (m, ...at) => clock(m[1], m[2], m[3], ...at));
  for (const form of [CLOCK_FORMS[2], CLOCK_FORMS[3], CLOCK_FORMS[4], BARE_HALF_HOUR]) take(form, (m, ...at) => clock(m[1], m[2], null, ...at));
  take(/\bnoon\b/g, () => ['12:00']);
  // "Thursday morning" with no clock time is a time itself. Any other loose one ("from nine to Friday afternoon",
  // "the morning visit to three") is a second time this file does not place: today's path.
  if (!times.length && parts.length === 1) {
    times.push({ index: parts[0].index, end: parts[0].index + parts[0][0].length, readings: [parts[0][1]] });
    used.add(parts[0].index);
  }
  times.sort((a, b) => a.index - b.index);
  return { times, unsupported: CLOCK_NOT_READ.test(rest) || parts.some((part) => !used.has(part.index)) };
}

/** Every plain number in folded words with the days blanked out, in order: [{ value, index, end }]. */
function numbersIn(rest) {
  return [...rest.matchAll(/(?<![\w.:/#*])\$?(\d+(?:\.\d+)?)(?![\w:/%]|\.\d)/g)]
    .map((m) => ({ value: Number(m[1]), index: m.index, end: m.index + m[0].length }));
}

/** True when folded words hold a word that changes a number and is not read here: "2 thousand", "3 quarters", "10 percent". */
const numberNotRead = (folded) => /\b(?:thousands?|millions?|grand|dozens?|couple|few|several|half|halves|quarters?|thirds?|fourths?|eighths?|percent|cents?|minus|negative|point \d)\b|%/.test(folded);
// A change by an amount ("up by ten", "ten bucks off", "go up fifteen dollars") is not the new price; "up to 85" is.
const PRICE_BY = /\b(?:by \$?\d+|more|less|off|extra|additional|discount|increase of|decrease of|(?:up|down|raise|increase|bump|lower|drop|reduce|cut|knock)\b(?!.*\b(?:to|at) \$?\d))/;

/** Runs of digits as a code is said: "4 5 1 2" and "45 12" are "4512". */
const digitRuns = (folded) => [...folded.matchAll(/(?<![\w.])\d+(?: \d+)*(?![\w.])/g)].map((m) => m[0].replace(/ /g, ''));

/** { amounts: [number], unclear: [[label, label]], unsupported }: the dollar amounts said, "sixty-one thirty-three" read as $61.33. */
function amountsIn(words, now = new Date()) {
  const money = normalizeSpokenMoney(words);
  const folded = fold(money.text).replace(/\b(\d+)(?: dollars| bucks)? (?:and )?(\d{1,2}) cents\b/g, (m, whole, cents) => `${whole}.${cents.padStart(2, '0')}`)
    .replace(/(?<![\d.$] ?)\b([1-9]) ([1-9]\d)\b(?! ?\d)/g, '$1$2'); // "one fifteen" is $115
  return { amounts: numbersIn(daysIn(folded, now).rest).map((n) => n.value), unclear: money.ambiguous.map((a) => a.candidates),
    unsupported: numberNotRead(folded) || PRICE_BY.test(folded) };
}

module.exports = { fold, daysIn, timesIn, numbersIn, numberNotRead, digitRuns, amountsIn, NUMBER_WORDS: [...VALUE.keys(), 'hundred'] };
