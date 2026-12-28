const { calendarPromise, promiseDueAt } = require('../services/text-promise-calendar');

// Sunday Dec 27 2026, 1:00 PM ET.
const SENT = '2026-12-27T18:00:00Z';
const ours = { direction: 'outbound', created_at: SENT };
const item = (description, extra = {}) => ({ party: 'waves', basis: 'promise', kind: 'other', description, due_text: null, due_at: null, due_date: null, ...extra });
const read = (description, extra, previous) => calendarPromise(item(description, extra), ours, previous);

describe('which text promises only the calendar can keep', () => {
  test.each([
    ['pull you off the schedule for tomorrow', { due_date: '2026-12-28' }, { type: 'remove', day: '2026-12-28' }],
    ['get you on the schedule for Friday', { due_text: 'today', due_date: '2026-12-27' }, { type: 'visit', day: '2027-01-01' }],
    ['cancel your Friday appointment', { due_text: 'today', due_date: '2026-12-27' }, { type: 'remove', day: '2027-01-01' }],
    ['take you off the calendar', {}, { type: 'remove', day: null }],
    ['cancel your visit tomorrow', {}, { type: 'remove', day: '2026-12-28' }],
    ['move your Tuesday visit to Friday at 10 a.m.', { due_date: '2026-12-29' }, { type: 'move', day: '2027-01-01', clock: '10:00' }],
    ['be there tomorrow at 9 a.m.', {}, { type: 'visit', day: '2026-12-28', clock: '09:00' }],
    ['on the schedule for 10 a.m. on Sunday, Jan 3', { due_date: '2027-01-03' }, { type: 'visit', day: '2027-01-03', clock: '10:00' }],
    ['be there tomorrow at 9', {}, { type: 'visit', day: '2026-12-28', clock: '09:00' }],
    ['be there tomorrow at 2:30', {}, { type: 'visit', day: '2026-12-28', clock: '14:30' }],
    ['move your visit', { due_text: 'to Friday', due_date: '2027-01-01' }, { type: 'move', day: '2027-01-01' }],
    ['move your visit', { due_text: 'Friday', due_date: '2027-01-01' }, { type: 'move', day: '2027-01-01' }],
    ['move your appointment', { due_text: 'Friday at 10 AM', due_at: '2027-01-01T15:00:00Z' }, { type: 'move', day: '2027-01-01', clock: '10:00' }],
    ['move your visit to Fri', {}, { type: 'move', day: '2027-01-01' }],
    ['move your visit to Friday at 3 PM', {}, { type: 'move', day: '2027-01-01', clock: '15:00' }],
    ['be there tomorrow at 3p', {}, { type: 'visit', day: '2026-12-28', clock: '15:00' }],
    ['move your visit', { due_text: 'Friday', due_date: '2027-01-01', quote: 'We will move your visit to Friday after 3 PM' }, { type: 'move', day: '2027-01-01', clock: '15:00', side: 'after' }],
    ['move your visit', { due_text: 'Friday', due_date: '2027-01-01', quote: 'We will move your 9 AM visit to Friday' }, { type: 'move', day: '2027-01-01' }],
    ['move your visit', { quote: 'We will move your visit to Friday' }, { type: 'move', day: '2027-01-01' }],
    ['move your visit', { due_text: 'Friday', quote: 'I am going to move your visit from Tuesday to Friday' }, { type: 'move', day: '2027-01-01' }],
    ['move your visit to Friday at noon', {}, { type: 'move', day: '2027-01-01', clock: '12:00' }],
    ['move your visit to Friday at 14:30', {}, { type: 'move', day: '2027-01-01', clock: '14:30' }],
    ['move your visit to 11:75 pm', {}, { type: 'move' }], // no such time
    ['come back out today', {}, { type: 'visit', day: '2026-12-27' }],
    ['be there tomorrow after 3 PM', {}, { type: 'visit', day: '2026-12-28', clock: '15:00', side: 'after' }],
    ['be there tomorrow', { quote: 'We will be there tomorrow after 3 PM' }, { type: 'visit', day: '2026-12-28', clock: '15:00', side: 'after' }],
    ['be there tomorrow', { due_text: 'tomorrow', quote: 'We will be there tomorrow afternoon' }, { type: 'visit', day: '2026-12-28', clock: '12:00', side: 'after' }],
    ['be there', { quote: 'We will be there Friday at 9 AM' }, { type: 'visit', day: '2027-01-01', clock: '09:00' }],
    ['move your visit to 3 PM', { due_text: 'Friday', quote: 'We will move your visit to Friday' }, { type: 'move', day: '2027-01-01', clock: '15:00' }],
    ['be there tomorrow', { quote: 'We will be there tomorrow at 3' }, { type: 'visit', day: '2026-12-28', clock: '15:00' }],
    ['be there at 3 PM', { quote: 'We will be there Friday' }, { type: 'visit', day: '2027-01-01', clock: '15:00' }],
    ['be there tomorrow by 1:00 PM', {}, { type: 'visit', day: '2026-12-28', clock: '13:00', side: 'by' }],
    ['be by tomorrow morning', {}, { type: 'visit', day: '2026-12-28', clock: '12:00', side: 'by' }],
    ['come out on Tuesday', {}, { type: 'visit', day: '2026-12-29' }],
  ])('%s', (words, extra, expected) => {
    expect(read(words, extra)).toEqual(expected);
  });

  test('a clock alone answers the day the customer just named, read against their own text', () => {
    const previous = { message_body: 'Can you come tomorrow?', created_at: '2026-12-26T18:00:00Z' };
    expect(read('be there at 9 a.m.', {}, { ...previous, created_at: SENT })).toEqual({ type: 'visit', day: '2026-12-28', clock: '09:00' });
    // "Tomorrow" written yesterday is today.
    expect(read('be there at 3 p.m.', {}, previous)).toEqual({ type: 'visit', day: '2026-12-27', clock: '15:00' });
  });

  test('the last day of "next week" is not the day of the visit', () => {
    expect(read('cancel your visit next week', { due_date: '2027-01-08' })).toBeNull();
    expect(read('come out next week', { due_date: '2027-01-08' })).toBeNull();
  });

  test('a visit with no day or clock never borrows the day the customer wrote about', () => {
    expect(read('come out and take a look', {}, { message_body: 'You called me today', created_at: SENT })).toBeNull();
  });

  test('a clock alone with no day named is its next occurrence', () => {
    expect(read('be there at 9 a.m.')).toEqual({ type: 'visit', day: '2026-12-28', clock: '09:00' });
  });

  test.each([
    ['a visit with no day or clock', 'come out and take a look'],
    ['two days', 'come out Tuesday or Wednesday'],
    ['a move to either of two days', 'move your visit to Tuesday or Wednesday'],
    ['money, not a visit', 'cancel that invoice today'],
    ['a call', 'call you tomorrow'],
    ['a call about a visit', "give you a call to see if we have a tech available for tomorrow's treatment"],
    ['a plan, not a visit', 'cancel the lawn care service'],
    ['nothing named', 'move this now'],
    ['a broad time', 'come out next week'],
    ['a move to a broad time', 'move your visit to next week'],
    ['one of two clocks', 'be there tomorrow at 9 AM or 3 PM'],
    ['a time and no day to move to', 'move your Friday visit to 3 PM'],
    ['a time alone to move to', 'move your visit to 3 PM'],
    ['a range of clocks', 'be there tomorrow between 9 and 11 AM'],
    ['a range with a dash', 'be there tomorrow 9-11 AM'],
    ['one of two clocks, with a comma', 'be there tomorrow at 9 AM, or at 3 PM'],
    ['a link, not a move', 'send you the link to reschedule your visit'],
    ['the schedule with no day', 'get you back on the schedule'],
  ])('left to the ordinary rules: %s', (_label, words) => {
    expect(read(words)).toBeNull();
  });

  test('sending something about a visit is not a visit', () => {
    expect(read('send confirmation of your visit on the schedule for Friday', { kind: 'send_appointment_confirmation' })).toBeNull();
  });

  test('a shortened due text never settles a choice of days', () => {
    expect(read('be there Tuesday', { quote: 'We will be there Tuesday or Wednesday', due_date: '2026-12-29' })).toBeNull();
    expect(read('be there tomorrow at 9 AM', { quote: 'We will be there tomorrow at 9 AM or 3 PM' })).toBeNull();
    expect(read('move your visit to Tuesday or Wednesday', { due_text: 'Tuesday', due_date: '2026-12-29' })).toBeNull();
  });

  test('a clock the reader could not settle is left to the ordinary rules', () => {
    expect(read('be there tomorrow at half past', { timing_unverified: true })).toBeNull();
  });

  test('only our own promise counts: never a customer\'s, a request, or an inbound text', () => {
    const words = 'pull you off the schedule for tomorrow';
    expect(calendarPromise(item(words, { party: 'customer' }), ours)).toBeNull();
    expect(calendarPromise(item(words, { basis: 'request' }), ours)).toBeNull();
    expect(calendarPromise(item(words), { ...ours, direction: 'inbound' })).toBeNull();
  });
});

test('the office hears two hours after the text; in the evening at once, before the phone goes quiet', () => {
  expect(promiseDueAt(ours)).toBe('2026-12-27T20:00:00.000Z');
  expect(promiseDueAt({ created_at: '2026-12-28T01:30:00Z' })).toBe('2026-12-28T01:30:00.000Z'); // 8:30 PM ET
});
