'use strict';

const { SCHEDULE_INTENT_RE, resolveOpenTimesServiceKey } = require('../services/email/email-draft-parity');

describe('which emails get our open times', () => {
  test.each([
    'When can you come?', 'what time will they be here', 'How soon could someone look at this?', 'Can someone come back out?',
    'Please send a technician out', 'Is there a later time that day?', 'Need this done asap', 'Can we reschedule?',
  ])('asks about timing: %s', (text) => { expect(SCHEDULE_INTENT_RE.test(text)).toBe(true); });

  test.each(['Thanks, payment sent', 'Is my dog safe on the lawn?', 'Please send the invoice'])('does not: %s', (text) => {
    expect(SCHEDULE_INTENT_RE.test(text)).toBe(false);
  });

  test('a visit we missed gives times for its own service, unless the email names another one', async () => {
    expect(await resolveOpenTimesServiceKey('c1', 'Can we schedule a termite inspection?', null, 'Lawn Care')).toBe('termite');
    expect(await resolveOpenTimesServiceKey('c1', 'Can you treat for fleas?', null, 'Lawn Care')).toBe('');
    expect(await resolveOpenTimesServiceKey('c1', 'Nobody showed up', null, 'Lawn Care')).toBe('lawn_care');
    expect(await resolveOpenTimesServiceKey('c1', 'Nobody showed up', null)).toBe('');
  });
});
