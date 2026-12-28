// Alert audit, owner 2026-12-27: finished threads that kept ringing, and the automatic replies they must not touch.
const { peersStillWaiting, closesThread, asksForAnswer, isSelfDone, leavesNothingToAnswer } = require('../services/sms-closed-thread');
const { isCourtesyOnly, outboundAsksForReply } = require('../services/sms-intent');
const { isGratitudeOnly } = require('../services/sms-gratitude');

const CLOSERS = ["We'll see you then!", 'We\u2019ll see you then!', 'Thanks see you soon', 'Thank you Adam sooo much. \u2600\ufe0f'];
test.each(CLOSERS)('closes the thread, unless we had asked something: %s', (body) => {
  expect(closesThread(body, { awaitingAnswer: false })).toBe(true);
  expect(closesThread(body, { awaitingAnswer: true })).toBe(false);
});
test.each(['See you tomorrow at 9', 'See you then, but come after 10', 'Thank you Spider so much', 'See you soon?', 'I really need you there'])('stays with a person: %s', (body) => {
  expect(closesThread(body, { awaitingAnswer: false })).toBe(false);
});
// The automatic "Our pleasure!" text reads sms-intent.js: this suite's wider wording must not reach it.
test('which customers get an automatic thank-you text does not change', () => {
  for (const body of ['Thanks see you soon', 'Thank you Adam sooo much. \u2600\ufe0f']) expect([body, isCourtesyOnly(body, { awaitingAnswer: false }), isGratitudeOnly(body)]).toEqual([body, false, false]);
  expect(outboundAsksForReply('Let us know if you want to reschedule.')).toBe(true);
});
test('an optional offer asks nothing; one that also asks if a time works does', () => {
  expect(asksForAnswer('We should be there by two. Let us know if you want to reschedule. Thank you.')).toBe(false);
  expect(asksForAnswer('Let us know if you need another day or if that works')).toBe(true);
  expect(asksForAnswer('Let us know if you need anything else and reply YES to keep your appointment')).toBe(true);
  expect(asksForAnswer('Does 9 AM work? Let us know if you want to reschedule.')).toBe(true);
});
test('a closing text never hides an earlier question of theirs', async () => {
  const row = (peer, message_body) => ({ peer, message_body, prior_outbound_body: 'You are booked.', media: [], metadata: {} });
  const every = [row('a', 'Can you bring the invoice?'), row('a', "We'll see you then!"), row('b', "We'll see you then!")];
  const loadEvery = jest.fn(async (peers) => every.filter((text) => peers.includes(text.peer)));
  expect(await peersStillWaiting([every[1], every[2], row('c', 'Hello?')], loadEvery)).toEqual(new Set(['a', 'c']));
  expect(loadEvery).toHaveBeenCalledWith(['a', 'b']);
});
test('"DONE!" answers the link they asked for just before, never another ask', async () => {
  const thread = (ask, minutes = 5) => [ask, 'I was able to copy and paste. DONE!'].map((message_body, i) => (
    { peer: 'a', endpoint: 'w', message_body, prior_outbound_body: 'Your report is ready.', media: [], metadata: {}, created_at: new Date(Date.UTC(2026, 11, 27, 15, i * minutes)) }));
  const waits = async (rows) => (await peersStillWaiting([rows[1]], async () => [...rows].reverse())).size;
  expect(await waits(thread('Can you resend the link?'))).toBe(0);
  expect(await waits(thread('Can you resend the link?', 200))).toBe(1);
  expect(await waits(thread('The portal charged me twice, please refund me'))).toBe(1);
  expect(await waits(thread('I still have ants'))).toBe(1);
  expect(await waits(thread('Please resend the link and call me'))).toBe(1);
  expect(await waits(thread('Please review the form'))).toBe(1);
  expect(await waits(thread('Please send the link to my tenant'))).toBe(1);
  expect(await waits(thread('Can you resend the link to the portal?'))).toBe(0);
  expect(await waits(thread('Can you resend the link to my email?'))).toBe(0);
  expect(await waits(thread('Please send the link to her'))).toBe(1);
  expect(await waits(thread('Please send the link to his email'))).toBe(1);
  expect(await waits(thread('Can you change my email address in the portal?'))).toBe(1);
});
test('the customer did it themselves', () => {
  expect(isSelfDone('I was able to copy and paste. DONE!')).toBe(true);
  for (const body of ['DONE!', 'I was able to pay but still see ants', 'I was able to log in and now it fails', 'I was able to get an error message', 'I was able to get an error message. Done!', 'I was able to log in. Can you call me?', 'I was able to move it to Friday', '']) expect([body, isSelfDone(body)]).toEqual([body, false]);
});
test('a waiting text: a picture, or no text of ours before it, stays', () => {
  const row = { message_body: "We'll see you then!", prior_outbound_body: 'You are booked for Friday.', media: [], metadata: {} };
  expect(leavesNothingToAnswer(row)).toBe(true);
  expect(leavesNothingToAnswer({ ...row, media: [{ url: 'x' }] })).toBe(false);
  expect(leavesNothingToAnswer({ ...row, prior_outbound_body: null })).toBe(false);
  expect(leavesNothingToAnswer({ ...row, prior_outbound_body: 'Does Friday at 9 work?' })).toBe(false);
});
