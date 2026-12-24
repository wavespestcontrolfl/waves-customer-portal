'use strict';

// The customer's yes to a time staff offered by text (schedule-visit-proof.js agreedAt). Fictional texts only.
jest.mock('../models/db', () => jest.fn());
const { agreedAt } = require('../services/schedule-visit-proof');

const thread = (...lines) => lines.map(([who, text], i) => ({ who: who === 'c' ? 'customer' : 'waves_staff', text, created_at: new Date(Date.UTC(2026, 0, 5, 15, i)) }));
const minute = (at) => at && at.getUTCMinutes();
const OFFER = ['s', 'Would noon tomorrow work for you and the tenant?'];

test.each([
  ['Yes can you call the tenant first'], ['Hi, not sure what happened to my text but yes tomorrow at noon is fine'], ['That works'], ['Sounds good, thank you'],
  ['Ok'], ['Sorry for the delay, yes noon works'], ['No problem, noon works'], ['No, that\'s fine'], ['Sorry, just saw this. Noon is good'], ['Noon is fine'], ['Perfect. The key is under the mat'],
])('a yes after the offer counts: %s', (yes) => { expect(minute(agreedAt(thread(OFFER, ['c', yes])))).toBe(1); });

test.each([
  ['That doesn’t work for me'], ['No, sorry'], ['Sorry, we have plans'], ['No thanks'], ['No, Friday works better'], ['Sorry, noon doesn\'t work'], ['I can\'t do noon'], ['Yes, but I found somebody else'], ['What will it cost?'], ['We no longer need it, ok?'],
])('anything else does not: %s', (reply) => { expect(agreedAt(thread(OFFER, ['c', reply]))).toBeNull(); });

test('a request to reschedule takes the yes back, also after a side question', () => {
  expect(agreedAt(thread(OFFER, ['c', 'Yes'], ['s', 'Do you have pets?'], ['c', 'No'], ['c', 'Sorry, I need to reschedule']))).toBeNull();
  expect(agreedAt(thread(OFFER, ['c', 'Yes'], ['s', 'Do you have pets?'], ['c', 'No'], ['c', 'Sorry, something came up']))).toBeNull();
  expect(minute(agreedAt(thread(OFFER, ['c', 'Yes, no need to reschedule'])))).toBe(1);
  expect(minute(agreedAt(thread(OFFER, ['c', 'Yes'], ['c', 'I don’t want to reschedule'])))).toBe(1);
});

test('asking again about the offered time is about the visit', () => {
  expect(agreedAt(thread(OFFER, ['c', 'Yes'], ['s', 'Is that time still good for you?'], ['c', 'No']))).toBeNull();
  expect(minute(agreedAt(thread(OFFER, ['c', 'Let me check'], ['s', 'Is that time still good for you?'], ['c', 'Yes'])))).toBe(3);
});

test('a yes needs an offered time before it, asked as a question', () => {
  expect(agreedAt(thread(['c', 'Yes please']))).toBeNull();
  expect(agreedAt(thread(['s', 'Did you get the report?'], ['c', 'Yes']))).toBeNull();
  expect(agreedAt(thread(['s', 'See you tomorrow at noon.'], ['c', 'Ok']))).toBeNull();
});

test('a later no takes the yes back, and a new offer and yes count again from the new yes', () => {
  const declined = [OFFER, ['c', 'Yes'], ['c', 'I found somebody to come sooner, so I won\'t need you']];
  expect(agreedAt(thread(...declined))).toBeNull();
  expect(minute(agreedAt(thread(...declined, ['s', 'Would Friday morning work instead?'], ['c', 'Yes'])))).toBe(4);
  expect(minute(agreedAt(thread(OFFER, ['c', 'Yes'], ['c', 'Yes, the key is out'])))).toBe(1);
  for (const courtesy of ['No problem', 'No worries, thank you', 'Sorry for the late reply']) expect(minute(agreedAt(thread(OFFER, ['c', 'Yes'], ['c', courtesy])))).toBe(1);
  expect(agreedAt(thread(OFFER, ['c', 'Yes'], ['c', 'Sorry, something came up']))).toBeNull();
});

describe('a question about something else', () => {
  test.each([
    ['a greeting', 'Good morning, did you get our quote?'],
    ['how it is going', 'How are the ants this morning?'],
    ['an email of ours', 'Did you get our email this afternoon?'],
    ['the door code for a visit already set', 'We have you on for 11:00 AM today. Is the door code still good?'],
    ['an email promised for tomorrow', 'I can email the quote tomorrow. Is this your best email?'],
    ['a quote by email', 'Can I email the quote tomorrow?'],
    ['a quote to get', 'Can I get you the quote tomorrow?'],
    ['a call back', 'Can we call you around noon tomorrow?'],
    ['a favour before a visit already set', 'We will be there tomorrow at 7 AM. Can you send the garage code?'],
  ])('%s offers no time, so a yes agrees to nothing', (_what, question) => { expect(agreedAt(thread(['s', question], ['c', 'Yes']))).toBeNull(); });

  test('its "no" takes back no agreement, and its "yes" makes none', () => {
    expect(minute(agreedAt(thread(OFFER, ['c', 'Yes'], ['s', 'Do you have pets?'], ['c', 'No'])))).toBe(1);
    expect(agreedAt(thread(OFFER, ['c', 'Let me check'], ['s', 'Do you have pets?'], ['c', 'Yes']))).toBeNull();
  });

  test('the offer is still answered around it', () => {
    expect(minute(agreedAt(thread(OFFER, ['s', 'Do you have pets?'], ['c', 'Yes'])))).toBe(2);
    expect(minute(agreedAt(thread(OFFER, ['c', 'Let me check'], ['s', 'Do you have pets?'], ['c', 'Yes, noon works'])))).toBe(3);
    expect(minute(agreedAt(thread(OFFER, ['c', 'Let me check'], ['s', 'Do you have pets?'], ['c', 'No, and yes that time works for me'])))).toBe(3);
    expect(minute(agreedAt(thread(OFFER, ['c', 'Let me check'], ['s', 'Do you have pets?'], ['c', 'No'], ['c', 'Yes, that works for the appointment'])))).toBe(4);
    expect(agreedAt(thread(OFFER, ['c', 'Yes'], ['s', 'Do you have pets?'], ['c', 'No, and I found somebody else']))).toBeNull();
    expect(agreedAt(thread(OFFER, ['c', 'Yes'], ['s', 'Do you have pets?'], ['c', 'No, I can\'t do noon any more']))).toBeNull();
    expect(agreedAt(thread(OFFER, ['c', 'Yes'], ['s', 'Do you have pets?'], ['c', 'No'], ['c', 'No, Friday instead please']))).toBeNull();
  });
});

// The ways staff really word an offer.
test.each([
  ['We have an opening tomorrow at noon. Would you like it?'], ['I have Friday morning open. Is that okay?'], ['We have tomorrow at noon available. Would you like that?'], ['Can I get you an appointment tomorrow?'], ['Can we check the traps tomorrow?'], ['Can we have you down for Tuesday?'], ['Can we check on the traps tomorrow?'], ['Can we have a technician there tomorrow?'], ['Can we get you scheduled for Friday morning?'],
  ['Can we come by tomorrow morning?'], ['Can I put you down for Friday morning?'], ['Would you like us there tomorrow?'], ['Can we do Friday morning?'], ['How does noon tomorrow sound?'], ['Can we come tomorrow at 9 a.m.?'], ['Can we send a technician tomorrow?'], ['Hey, how\'s around 11 AM?'], ['Noon tomorrow?'], ['How about Friday at 9 am?'], ['Is noon good for you?'],
  ['I can come by tomorrow between 4 and 6 PM to check the traps. Does that time work for you?'], ['I could come today. Would this work for you at like 4:30, 5?'],
  ['You want us to swing by later this afternoon?'], ['Are ya\'ll around most of the day today?'], ['How does 5 PM today work for y\'all?'],
  ['Good morning! Does 9:15 to 9:30 AM today work, or is around 5 PM better?'], ['We moved it to Monday, 4-6 PM. Does that work, and is the code still good?'],
  ['So, you meant Saturday at noon, correct?'], ['When do you get home? I think we can do it Sunday afternoon.'],
  ['I may have to do it later this afternoon, around six. Any problem with this? Also, is the beehive still there?'],
])('an offer: %s', (offer) => { expect(minute(agreedAt(thread(['s', offer], ['c', 'Yes'])))).toBe(1); });

test('a question about the visit that names no time is still about the offer', () => {
  expect(minute(agreedAt(thread(['s', 'We are near you today. What availability do you have?'], ['c', 'Today after 12?'], ['s', 'Closer to two. Does this work for you?'], ['c', 'Yes'])))).toBe(3);
});
