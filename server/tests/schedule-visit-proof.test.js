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
