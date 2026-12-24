// "Sorry wrong number" from a customer on file (owner 2026-12-24): which wordings are only the sender's own slip, and
// that no later reader of the saved text re-applies the opt-out. The webhook side is in twilio-webhook-optout-bell.test.js.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { isUnclearWrongNumber, loggedOptCommand } = require('../services/messaging/unclear-wrong-number');
const { detectSmsOptCommand } = require('../services/messaging/opt-out-detector');
const { smsSuggestionText } = require('../services/reservice-office-request');

test.each([
  'wrong number', 'Wrong number!', 'Sorry, wrong number 😂', 'so sorry\nwrong number', 'Sorry - wrong number',
  'Sorry called wrong number.', 'I texted the wrong number', 'Sorry I must have the wrong number',
  "sorry wrong number, didn't mean to text you", 'Sorry wrong number ..ok my kids will be home ',
  'Sorry wrong number. The tenant will be at the appointment',
])('only the sender’s own slip: %s', (body) => {
  expect(isUnclearWrongNumber(body)).toBe(true);
});

test.each([
  'you have the wrong number', "you've got the wrong number", 'you texted the wrong number', 'you have the wrong person', 'not my number',
  'This is the wrong number', 'the wrong number', "wrong number, this isn't Casey", 'wrong number, I am not Casey', 'Wrong number. Who is this?',
  'wrong number, nobody by that name', 'wrong number, stop texting me', 'Wrong number. STOP', 'wrong number cancel', 'Wrong number. Remove me',
  'Wrong number. dont text me', 'wrong number, lose my number', 'wrong number. new phone', 'wrong number, take me off your list',
])('anything else stays an opt-out for everyone: %s', (body) => {
  expect(isUnclearWrongNumber(body)).toBe(false);
  expect(detectSmsOptCommand(body).action).toBe('opt_out');
});

test.each(['I gave you the wrong number', 'The tech called the wrong number, please call my cell', 'Nobody was home', ''])('not a wrong-number slip at all: %s', (body) => {
  expect(isUnclearWrongNumber(body)).toBe(false);
  expect(detectSmsOptCommand(body)).toEqual({ action: null });
});

test('a saved text the webhook let through is never read as an opt-out again; one it did not still is', () => {
  const row = { message_body: 'Sorry wrong number. My kids will be home', message_type: 'inbound' };
  for (const metadata of [{ wrong_number_unclear: true }, '{"wrong_number_unclear":true}']) {
    expect(loggedOptCommand({ ...row, metadata })).toEqual({ action: null });
    expect(smsSuggestionText({ ...row, metadata })).toBe(row.message_body);
  }
  for (const metadata of [null, {}, 'not json']) {
    expect(loggedOptCommand({ ...row, metadata }).action).toBe('opt_out');
    expect(smsSuggestionText({ ...row, metadata })).toBeNull();
  }
});
