// The two clocks and the message rule, without a database.
jest.mock('../models/db', () => jest.fn());
const { bucketOf, officeWait, usualWait } = require('../services/speed-to-lead');
const { _test: { leftMessage } } = require('../services/lead-reach-stats');

const OPEN = { start: '08:00', end: '20:00', closed: new Set(['2026-12-25']) };
const at = (time) => new Date(time).getTime();

describe('office hours', () => {
  const wait = (asked, answered) => officeWait(at(asked), at(answered), OPEN);
  test('nights and closed days do not count', () => {
    // Christmas Eve 7:50 PM, then closed all Christmas, answered at 8:20 AM on the 26th.
    expect(wait('2026-12-24T19:50:00-05:00', '2026-12-26T08:20:00-05:00')).toEqual({ minutes: 30, sameDay: false });
    // 9 PM, answered the next morning: the first open day is that one.
    expect(wait('2026-12-21T21:00:00-05:00', '2026-12-22T09:00:00-05:00')).toEqual({ minutes: 60, sameDay: true });
    expect(wait('2026-12-25T10:00:00-05:00', '2026-12-25T10:30:00-05:00')).toEqual({ minutes: 0, sameDay: true });
  });
  test('holds across the clock change', () => {
    expect(wait('2026-10-31T19:00:00-04:00', '2026-11-01T09:00:00-05:00').minutes).toBe(120);
  });
});

describe('bucketOf', () => {
  const answer = (minutes, fields = {}) => ({ askedAt: at('2026-12-21T22:00:00-05:00'), minutes, at: minutes == null ? null : at('2026-12-21T22:00:00-05:00') + minutes * 60000, live: false, unclear: false, booked: false, ...fields });
  test('each person falls in one row', () => {
    expect([answer(0, { live: true }), answer(5), answer(60), answer(90), answer(125), answer(null), answer(null, { unclear: true }), answer(null, { booked: true })].map((a) => bucketOf(a)))
      .toEqual(['live', 'five', 'hour', 'day', 'later', 'none', 'unclear', 'booked']);
  });
  test('the usual wait leaves out live calls and people nobody answered', () => {
    expect(usualWait([answer(0, { live: true }), answer(10), answer(20), answer(6000), answer(null)])).toBe(20);
    expect(usualWait([answer(null)])).toBeNull();
  });
});

test('a message is ours only when our side says who we are and more', () => {
  expect(leftMessage('Caller: Leave a message.\nAgent: Hey, this is Sam with Waves, call me back when you can.')).toBe(true);
  expect(leftMessage('Agent: Hi. Sam from Waves.')).toBe(false);
  expect(leftMessage('Agent: Please hold while I connect you to the person you are calling today.')).toBe(false);
  expect(leftMessage('Caller: You have reached Waves of Grain, please leave a message after the tone, thank you.')).toBe(false);
  expect(leftMessage(null)).toBe(false);
});
