const { readWhen } = require('../services/dictation-when');

// Thursday, December 24, 2026, 9:30 AM Eastern.
const NOW = new Date('2026-12-24T14:30:00Z');
const send = (words, extra) => readWhen(words, { kind: 'datetime', future: true, ...extra }, NOW);
const date = (words, extra) => readWhen(words, { kind: 'date', ...extra }, NOW);

describe('a spoken send time', () => {
  test.each([
    ['Hey, can you send this Monday at 8 a.m.?', ['2026-12-28T08:00']],
    ['Send it at Monday at 8 a.m.', ['2026-12-28T08:00']],
    ['Send this tomorrow at 8', ['2026-12-25T08:00']],
    ['Friday at two', ['2026-12-25T14:00']],
    ['send it at 3:15 pm', ['2026-12-24T15:15']],
    ['December 30th at noon', ['2026-12-30T12:00']],
    ['in two weeks at 9 am', ['2027-01-07T09:00']],
    ['the first of May at 5 pm', ['2027-05-01T17:00']],
  ])('%s', (words, values) => expect(send(words)).toEqual({ values, missing: null }));

  test('everyday words around a day and time do not get in the way', () => {
    expect(send('Monday at 8 am in the morning').values).toEqual(['2026-12-28T08:00']);
    for (const words of ['Hey, can you please schedule this text for Monday at 8 a.m.', 'okay, let\'s send it to the customer on Monday at 8 am', 'I want this message to go out Monday at 8 in the morning', 'move the appointment to Monday at 8 am eastern time, thanks', 'um, how about Monday around 8']) {
      expect(send(words).values).toEqual(['2026-12-28T08:00']);
    }
  });

  test('two different days, or a six that could be morning or evening, are both offered', () => {
    expect(send('Send this tomorrow at Monday at 8 a.m.').values).toEqual(['2026-12-25T08:00', '2026-12-28T08:00']);
    expect(send('Monday at 6').values).toEqual(['2026-12-28T06:00', '2026-12-28T18:00']);
  });

  test('nothing is guessed: no clock time, a vague one, a past one', () => {
    expect(send('send it immediately')).toEqual({ values: [], missing: 'time' });
    expect(send('Friday evening')).toEqual({ values: [], missing: 'time' });
    expect(send('Friday morning')).toEqual({ values: [], missing: 'time' });
    expect(send('previous Friday at 8 am')).toEqual({ values: [], missing: 'range' });
    expect(send('the previous one Friday at 8 am').values).toEqual([]);
    expect(send('today at 8 am')).toEqual({ values: [], missing: 'range' });
    expect(send('sometime next week at 8 am')).toEqual({ values: [], missing: 'day' });
  });

  test('two days each said with a time stay two pairs, and any other mix is not read', () => {
    const both = ['2026-12-25T08:00', '2026-12-28T15:00'];
    expect(send('tomorrow at 8 am or Monday at 3 pm').values).toEqual(both);
    expect(send('8 am tomorrow or 3 pm Monday').values).toEqual(both);
    expect(send('tomorrow or Monday at 8 am or at 3 pm')).toEqual({ values: [], missing: 'day' });
  });

  test.each(['in two weeks and one day at 8 am', 'in a week and a half at 8 am', 'in one and a half weeks at 8 am', 'in two or three days at 8 am',
    'one and a half weeks from now at 8 am', 'two or three days from now at 8 am', 'in two weeks on Friday at 8 am', 'two days from Friday at 8 am', 'last March 5th at 8 am',
    'tomorrow at 8.30 am', 'tomorrow at 8 am or Monday at 25 pm', 'tomorrow at 8 am or Monday at 8.30', 'December 30th or 31st at 8 am', 'Monday at 8 am or 9 30 5',
    'Christmas at 5 pm', "New Year's Eve at 5 pm", 'first of May at 5 pm', 'Mondays at 5 pm', 'tomorrow at 3 pm in the morning', 'tomorrow afternoon at 8:30 am', '3 pm tomorrow morning', 'the third of next May at 8 am', 'Friday the week after at 8 am', 'every Friday at 8 am', 'a fortnight Friday at 8 am', 'tomorrow at 3 pm not 8 am', 'tomorrow at 3 pm instead of 8 am', "tomorrow at 3 pm, don't do 8 am", 'Tues at 5 pm'])(
    '%s fills in nothing', (words) => expect(send(words).values).toEqual([]));

  test('a time the clocks skip in spring is asked for again', () => {
    expect(send('March 14th 2027 at 2:30 am')).toEqual({ values: [], missing: 'time' });
    expect(send('March 14th 2027 at 3:30 am').values).toEqual(['2027-03-14T03:30']);
    expect(send('November 7th 2027 at 1:30 am').values).toEqual(['2027-11-07T01:30']);
  });

  test('a clock time alone keeps the day already in the box', () => {
    expect(send('make it 10 am', { current: '2026-12-29T08:00' }).values).toEqual(['2026-12-29T10:00']);
  });
});

describe('a spoken date', () => {
  test.each([
    ['yesterday', ['2026-12-23']],
    ['last Friday', ['2026-12-18']],
    ['last Thursday', ['2026-12-17']],
    ['previous Friday', ['2026-12-18']],
    ['this past Friday', ['2026-12-18']],
    ['previous March 5th', ['2026-03-05']],
    ['3 days ago', ['2026-12-21']],
    ['December 3rd', ['2026-12-03']],
    ['March 5th', ['2027-03-05']],
    ['next December 3rd', ['2027-12-03']],
    ['last March 5th', ['2026-03-05']],
    ['two weeks ago', ['2026-12-10']],
    ['a week from today', ['2026-12-31']],
    ['January 5th 2026', ['2026-01-05']],
    ['the 20th', ['2026-12-20', '2027-01-20']],
  ])('%s', (words, values) => expect(date(words)).toEqual({ values, missing: null }));

  test('a year, "last" or "next" said with one day leaves the other alone', () => {
    expect(date('yesterday or December 3rd').values).toEqual(['2026-12-23', '2026-12-03']);
    expect(date('next December 3rd or December 5th').values).toEqual(['2027-12-03', '2026-12-05']);
    expect(date('last March 5th or March 9th').values).toEqual(['2026-03-05', '2027-03-09']);
    expect(date('Friday or the 20th').values).toEqual(['2026-12-25', '2026-12-20', '2027-01-20']);
  });

  test('a day only partly read fills in nothing', () => {
    expect(date('December 3rd or 4th').values).toEqual([]);
    expect(date('Dec 3 25').values).toEqual([]);
    expect(date('Monday at 8 am').values).toEqual(['2026-12-28']);
  });

  test("the box's own limits hold", () => {
    expect(date('the 20th', { max: '2026-12-24' }).values).toEqual(['2026-12-20']);
    expect(date('the 20th', { min: '2026-12-24' }).values).toEqual(['2027-01-20']);
    expect(date('March 5th', { max: '2026-12-24' }).values).toEqual(['2026-03-05']);
    expect(date('December 3rd', { min: '2026-12-24' }).values).toEqual(['2027-12-03']);
    expect(date('December 3rd', { min: '2026-12-01', max: '2027-12-31' }).values).toEqual(['2026-12-03']);
    expect(date('Friday, not Monday')).toEqual({ values: [], missing: 'day' });
    expect(date('tomorrow', { max: '2026-12-24' })).toEqual({ values: [], missing: 'range' });
  });
});

test('a spoken time', () => {
  const time = (words) => readWhen(words, { kind: 'time' }, NOW).values;
  expect(time('three thirty')).toEqual(['15:30']);
  expect(time('9')).toEqual(['09:00']);
  expect(time('7:45 am')).toEqual(['07:45']);
  expect(time('an hour later than 8 am')).toEqual([]);
});
