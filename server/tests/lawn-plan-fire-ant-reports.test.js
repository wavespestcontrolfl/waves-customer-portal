/**
 * Owner 2027-01-01: "I just think we include fire ants. It doesn't have to go back to the office." A fire ant report in the lawn or
 * yard from a customer whose lawn plan is active is a covered LAWN re-service, like chinch bugs. Everyone else keeps the earlier
 * handling: a pest plan covers mounds near the home, and the open lawn goes to a person.
 */
const {
  reportedReserviceLanes: lanes,
  reportedReserviceExcludedSpecialty: needsPerson,
  laneForFireAntReport,
  namesOtherService,
} = require('../services/reservice-scheduler');
const drafter = require('../services/sms-shadow-drafter');

const YARD = ['Fire ants are back in the yard', 'Fire ants are back across the lawn', 'I have fire ants in my yard', 'Fire ant mounds are all over the lawn again'];

describe('which line a fire ant report belongs to, by plan', () => {
  test.each(YARD)('%s', (text) => {
    for (const plan of [['lawn'], ['pest', 'lawn']]) {
      expect(lanes(text, plan)).toEqual(['lawn']);
      expect(needsPerson(text, plan)).toBe(false);
    }
    for (const plan of [['pest'], [], undefined]) {
      expect(lanes(text, plan)).toEqual([]);
      expect(needsPerson(text, plan)).toBe(true);
    }
  });

  test('near the home stays with the pest plan; a lawn plan alone does not take it', () => {
    for (const plan of [['pest'], ['pest', 'lawn'], ['lawn'], []]) expect(lanes('Fire ants are back near the house', plan)).toEqual(['pest']);
  });

  test('a report that names no place is the lawn plan\'s only when no pest plan covers it', () => {
    expect(lanes('The fire ants are back', ['lawn'])).toEqual(['lawn']);
    for (const plan of [['pest'], ['pest', 'lawn'], []]) expect(lanes('The fire ants are back', plan)).toEqual(['pest']);
  });

  test('other pests in the report keep their own line, and a separately sold one still goes to a person', () => {
    expect(lanes('Spiders are back in the kitchen, and the fire ants are back in the yard', ['pest', 'lawn'])).toEqual(['pest', 'lawn']);
    expect(lanes('Chinch bugs and fire ants are back in the yard', ['lawn'])).toEqual(['lawn']);
    expect(needsPerson('Fire ants are back in the yard and termites are back', ['lawn'])).toBe(true);
    expect(lanes('The ants are back in the yard', ['pest', 'lawn'])).toEqual(['pest']);
    expect(lanes('Fire ants in the yard were gone but now they are back', ['lawn'])).toEqual(['lawn']);
  });

  test('a call, form or photo filed as pest moves to lawn only for fire ants the lawn plan covers', () => {
    expect(laneForFireAntReport('Caller has fire ant mounds in the front yard.', 'pest', ['pest', 'lawn'])).toBe('lawn');
    expect(laneForFireAntReport('Fire Ants', 'pest', ['lawn'])).toBe('lawn');
    expect(laneForFireAntReport('Caller has fire ant mounds in the front yard.', 'pest', ['pest'])).toBe('pest');
    expect(laneForFireAntReport('Ants in the kitchen', 'pest', ['lawn'])).toBe('pest');
    expect(laneForFireAntReport('No fire ants, just ants in the yard', 'pest', ['lawn'])).toBe('pest');
  });

  test('a covered fire ant report is not "another service"', () => {
    expect(namesOtherService('Fire ants are back in the yard', 'lawn', ['lawn'])).toBe(false);
    expect(namesOtherService('Fire ants are back in the yard', 'lawn', ['pest'])).toBe(true);
  });
});

describe('the text reply', () => {
  const gate = process.env.GATE_SMS_REAL_ANSWERS;
  beforeAll(() => { process.env.GATE_SMS_REAL_ANSWERS = 'true'; });
  afterAll(() => { if (gate === undefined) delete process.env.GATE_SMS_REAL_ANSWERS; else process.env.GATE_SMS_REAL_ANSWERS = gate; });
  const link = [{ type: 'escalate', note: 'send_reservice_link' }];
  const facts = (eligible, booked) => `X\n${drafter.reserviceFactLine(eligible, booked)}\nBILLING:`;
  const check = (reply, factsBlock, inboundMessage, intendedActions = link) => drafter.validateReserviceOffer({ reply, factsBlock, intendedActions, inboundMessage });

  test.each(YARD)('a lawn plan customer is owed the free lawn re-service: %s', (text) => {
    for (const plan of [['lawn'], ['pest', 'lawn']]) {
      const owed = check('Sorry about that.', facts(plan), text, []);
      expect(owed.ok).toBe(false);
      expect(owed.violations[0]).toMatch(/offer the covered free re-service/);
      expect(check('You are covered for a free lawn re-service for the fire ants in your yard. About how many mounds do you see?', facts(plan), text)).toMatchObject({ ok: true, promisedLanes: ['lawn'] });
      expect(check('You are covered for a free re-service for that. About how many mounds do you see?', facts(plan), text)).toMatchObject({ ok: true, promisedLanes: ['lawn'] });
      expect(drafter.reserviceMixedRequest({ inboundMessage: text, context: null, coveredLanes: plan })).toBe(false);
    }
  });

  test.each(YARD)('with no lawn plan it is neither owed nor promised: %s', (text) => {
    for (const plan of [['pest'], []]) {
      expect(check('Sorry about that, a teammate will take a look.', facts(plan), text, []).ok).toBe(true);
      expect(check('You are covered for a free re-service for that.', facts(plan), text).ok).toBe(false);
      expect(check('You are covered for a free lawn re-service for that.', facts(plan), text).ok).toBe(false);
    }
  });

  test('a lawn re-service already booked: the reply refers to it, and the pest line is not offered', () => {
    const block = facts(['pest'], { lawn: { date: '2027-01-07', windowStart: '09:00' } });
    expect(check('Sorry about that.', block, YARD[0], []).violations[0]).toMatch(/lawn.*ALREADY BOOKED/);
    expect(check('You are covered for a free pest re-service for that.', block, YARD[0]).ok).toBe(false);
  });

  test('a pest plan keeps its fire ant offer near the home, however the reply words it', () => {
    expect(check('You are covered for a free fire ant re-service.', facts(['pest']), 'Fire ants are back near the house')).toMatchObject({ ok: true, promisedLanes: ['pest'] });
  });
});
