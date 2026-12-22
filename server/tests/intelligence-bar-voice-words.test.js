/** The days, clock times, amounts and codes in a spoken command, read by code (services/intelligence-bar/voice-words.js).
 * "Now" is Monday 2026-12-21, 10:00 AM Eastern. Two readings, or none, become a question in voice-fast.js. */
const Words = require('../services/intelligence-bar/voice-words');

const NOW = new Date('2026-12-21T15:00:00Z');
const days = (words) => Words.daysIn(Words.fold(words), NOW).days.map((d) => d.readings);
const times = (words) => Words.timesIn(Words.daysIn(Words.fold(words), NOW).rest).times.map((t) => t.readings);
const notRead = (words) => { const d = Words.daysIn(Words.fold(words), NOW); return d.unsupported || Words.timesIn(d.rest).unsupported; };

test.each([
  ['tomorrow', [['2026-12-22']]],
  ['Thursday', [['2026-12-24']]],
  ['Dec. 24th', [['2026-12-24']]],
  ['January fourth', [['2027-01-04']]],
  ['the 5th of January', [['2027-01-05']]],
  ['the 5th of January 2028', [['2028-01-05']]],
  ['7 January', [['2027-01-07']]],
  ['at 3 January 4th', [['2027-01-04']]],
  ['January 5th twenty twenty eight', [['2028-01-05']]],
  ['Tuesday the 29th', [['2026-12-29']]],
  ['this afternoon', [['2026-12-21']]],
  ['next Thursday', [['2026-12-24', '2026-12-31']]],
  ['Monday', [['2026-12-21', '2026-12-28']]],
  ['Friday the 24th', [[]]],
  ['from Tuesday to Wednesday', [['2026-12-22'], ['2026-12-23']]],
])('day: %s', (words, readings) => { expect(days(words)).toEqual(readings); });

test.each([
  ['at three', [['15:00']]],
  ['at 9', [['09:00']]],
  ['at 3:30 p.m.', [['15:30']]],
  ['twelve thirty on Wednesday', [['12:30']]],
  ['nine in the morning on Saturday', [['09:00']]],
  ['at noon', [['12:00']]],
  ['make that one o\'clock', [['13:00']]],
  ['Thursday morning', [['morning']]],
  ['at seven', [['07:00', '19:00']]],
  ['from nine in the morning to three in the afternoon tomorrow', [['09:00'], ['15:00']]],
  ['from nine in the morning to three', [['09:00'], ['15:00']]],
  ['tomorrow morning at seven', [['07:00']]],
  ['at 3 on Friday afternoon', [['15:00']]],
])('time: %s', (words, readings) => { expect(times(words)).toEqual(readings); });

test.each(['12/24/28', '7/4/27 at 3', 'ten to three tomorrow', 'twenty minutes to four', 'at 5 of 3', 'ten before two'])('a piece touching a day or time is not read, so today\'s path: %s', (words) => { expect(notRead(words)).toBe(true); });
test.each(['12/24', '12/24/2026 at 3', 'from ten to three tomorrow', 'the ten to three', 'from Tuesday at 10 to Wednesday at 3'])('nothing left over: %s', (words) => { expect(notRead(words)).toBe(false); });
test.each([['the gate code is oh oh seven one', '0071'], ['the code is oh five nine two', '0592'], ['code oh oh oh four', '0004']])('every zero of a code: %s', (words, code) => {
  expect(Words.digitRuns(Words.fold(words))).toEqual([code]);
});
test.each(['in two weeks', 'next week', 'Thursday after 3', 'by Friday', 'the end of the month', 'between 2 and 4', 'from Thursday morning to Friday afternoon',
  'from nine on Thursday to Friday afternoon', 'the morning visit to three',
  'tonight at nine', 'at nine at night',
  'Wednesday after next', 'the day before tomorrow', 'Thursday or later', '5 January, eleven thirty'])('not read, so today\'s path: %s', (words) => {
  expect(notRead(words)).toBe(true);
});

test.each([
  ['forty nine dollars', [49]],
  ['a hundred and fifteen bucks', [115]],
  ['one twenty five', [125]],
  ['forty five bucks and fifty cents', [45.5]],
  ['45 bucks and 5 cents', [45.05]],
  ['two thousand dollars', [2000]],
  ['from 45 to 52', [45, 52]],
  ['15, no, 50 dollars', [15, 50]],
])('amount: %s', (words, amounts) => { expect(Words.amountsIn(words, NOW).amounts).toEqual(amounts); });

test.each(['two thousand milliliters', 'three thousand five hundred', 'two dozen traps', 'three quarters of a gallon', 'a couple gallons', 'half gallon', '-5 gallons', 'minus five gallons'])('a number not read, so today\'s path: %s', (words) => {
  expect(Words.numberNotRead(Words.fold(words))).toBe(true);
});
test.each(['up by ten dollars', 'ten bucks off', 'raise it ten percent', 'fifty cents more', '-45 dollars', '-$45'])('not a new price, so today\'s path: %s', (words) => {
  expect(Words.amountsIn(words, NOW).unsupported).toBe(true);
});
test.each(['half a gallon', 'two and a half gallons', 'a hundred and five ounces', 'two point five gallons'])('a number read whole: %s', (words) => {
  expect(Words.numberNotRead(Words.fold(words))).toBe(false);
});

test.each([
  ['two point five gallons', [2.5]],
  ['two point zero five gallons', [2.05]],
  ['two point oh five gallons', [2.05]],
  ['point five gallons', [0.5]],
  ['point zero five gallons', [0.05]],
  ['.5 gallons', [0.5]],
  ['two point two five gallons', [2.25]],
  ['two point twenty five gallons', [2.25]],
])('quantity: %s', (words, numbers) => { expect(Words.numbersIn(Words.fold(words)).map((n) => n.value)).toEqual(numbers); });

test.each([
  ['the code is four five one two', ['4512']],
  ['the code is forty five twelve', ['4512']],
  ['the code is oh five nine two', ['0592']],
  ['0 0 7 1', ['0071']],
])('code: %s', (words, runs) => { expect(Words.digitRuns(Words.fold(words))).toEqual(runs); });
