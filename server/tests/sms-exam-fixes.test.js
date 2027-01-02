// What the 127-text exam found (owner 2027-01-02 "Yes, fix them"). Every text here is made up.
const label = require('../services/sms-label-facts');
const drafter = require('../services/sms-shadow-drafter');
const { closesThread } = require('../services/sms-closed-thread');
const { noReplyNeeded } = require('../services/estimate-conversion-agent')._test;
const { isCourtesyOnly } = require('../services/sms-intent');
const { quotesEmailsSection } = require('../services/sms-quotes-emails-facts');

const SAVED = process.env.GATE_SMS_REAL_ANSWERS;
beforeEach(() => { process.env.GATE_SMS_REAL_ANSWERS = 'true'; });
afterAll(() => { if (SAVED === undefined) delete process.env.GATE_SMS_REAL_ANSWERS; else process.env.GATE_SMS_REAL_ANSWERS = SAVED; });
const passes = (reply, inbound) => drafter.validateComplianceCopy({ reply, factsBlock: '', inboundMessage: [inbound] }).ok;

describe('a home or yard word beside a booking question is not "is it safe to go back in?"', () => {
  test.each([
    ['I have a mouse problem in my backyard and pool deck. Is that something you can help with?', 'Yes, we do rodent trapping. It includes the setup visit and at least one trap check.'],
    ['You said there may be a chance to get me worked in to Friday March 5? Is that still a possibility? I am scheduled for March 6 but would love to have the house treated before the furniture is moved in.', 'Yes, Friday, March 5 from 11:00 AM - 1:00 PM is open. Want me to move your visit to that time?'],
    ["I won't be home then. When is your next morning appointment?", 'The next morning opening is Friday, March 5, 9:00 AM - 11:00 AM. Does that work for you?'],
  ])('%s', (inbound, reply) => expect(passes(reply, inbound)).toBe(true));

  test.each([
    'The lawn was treated. Is that possible?', 'We want to use the pool deck. Is that possible?', 'We plan to have a party in the yard Friday. Is that possible?',
    'I want to be in my house at noon. Is that possible?', 'Can we go in the house? When is your next appointment?', 'Is the house safe? When is your next opening?',
    'The dogs are in the yard. Is that something you can help with?', 'You sprayed the kitchen. When is your next opening? Is it ok in there?', 'We need to sleep here tonight. Can you help with that?',
  ])('still held: %s', (inbound) => {
    expect(label.askedLabelKinds([inbound])).toContain('reentry');
    expect(passes('Yes, go ahead.', inbound)).toBe(false);
  });

  test('a booking question never lets a safety or timing claim through', () => {
    const inbound = 'I have ants in my kitchen. When is your next opening?';
    for (const reply of ['Friday. Our products are safe for pets.', 'Friday. You can go back in the house after 2 hours.', 'Friday. Keep the kids out until the next morning.']) expect([reply, passes(reply, inbound)]).toEqual([reply, false]);
  });
});

test('"next morning" is a wait, unless it names an opening', () => {
  expect(label.hasUngroundedLabelClaim('The next morning opening is Friday, March 5, 9:00 AM - 11:00 AM.')).toBe(false);
  for (const s of ['Go out the next morning.', 'Wait until the next morning.', 'Your dogs can go out the next morning slot.']) expect([s, label.hasUngroundedLabelClaim(s)]).toEqual([s, true]);
});

describe('"are you still coming?" is not answered by the status sentence alone', () => {
  const facts = `UPCOMING SERVICES:\nx\n${drafter.VISIT_LOOPS_HEADER}\n- WINDOW PASSED: x\n`;
  const ok = (reply, inboundMessage) => drafter.validateOpenLoopAnswer({ reply, factsBlock: facts, intendedActions: [{ type: 'escalate', note: 'needs_person' }], inboundMessage }).ok;
  const status = 'Your Quarterly Pest visit is still on our schedule and is not marked done yet.';
  test('held alone, or with only an apology', () => {
    for (const reply of [status, `Sorry for the delay on this visit. ${status}`, `We apologize for the delay. ${status}`]) {
      expect(ok(reply, 'Hi, are you still planning to visit today?')).toBe(false);
      expect(ok(reply, 'What time will you be here?')).toBe(false);
    }
  });
  test('passes with a real answer, for another question, and as an ABSTAIN', () => {
    expect(ok(`Sorry for the delay. We should be there around 4:15 PM. ${status}`, 'Are you still coming today?')).toBe(true);
    expect(ok(status, 'Was the service done this morning?')).toBe(true);
    expect(ok('', 'Are you still coming today?')).toBe(true);
  });
});

describe('plain thank-yous wait for nobody', () => {
  const needsNone = (body, last = 'Your report is ready.') => noReplyNeeded({ intent: 'other' }, [{ direction: 'outbound', body: last }], body);
  test.each(['Interesting ok thanks!', 'Thank you! \nHappy Sunday', 'I was able to copy and paste. DONE!'])('%s', (body) => {
    expect(needsNone(body)).toBe(true);
    expect(needsNone(body, 'Does Friday at 9 AM work?')).toBe(false); // it may answer what we asked
  });
  test.each(['Interesting', 'Interesting, why is that?', 'Interesting, ok thanks but I still see ants', 'Thank you! Happy Sunday, can you come Monday', 'Happy Sunday works for me'])('stays: %s', (body) => expect(needsNone(body)).toBe(false));
  test('the automatic "Our pleasure!" text reads another rule, which did not change', () => {
    for (const body of ['Interesting ok thanks!', 'Thank you! Happy Sunday']) expect([closesThread(body, { awaitingAnswer: false }), isCourtesyOnly(body, { awaitingAnswer: false })]).toEqual([true, false]);
  });
});

test('the prompt and the quote facts carry the other rules', () => {
  const prompt = drafter.buildSystemPrompt();
  expect(prompt).toContain('That is not a conflict when one of the two is a SCHEDULE CHANGES sentence.');
  expect(prompt).toContain('that the visit is still on our schedule is not an answer.');
  expect(quotesEmailsSection({ quotes: ['- The quote started March 1 was NEVER sent to them, and it has expired.'] })).toContain('when they ask how to get a quote, or for a new one, answer that alone and mention none of these');
});
