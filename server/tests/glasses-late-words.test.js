/** Which commands said with no signal may still run later (services/glasses-late-words.js). */
const { mayRun, refusal, sayAgain, fromEarlier } = require('../services/glasses-late-words');
const { actions } = require('../services/intelligence-bar/action-registry');

const VISIT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const NOON = new Date('2026-12-28T17:00:00Z'); // 12:00 PM in Florida
const at = (clock) => Date.parse(`2026-12-28T${clock}-05:00`);
const runs = (words, visitId = VISIT) => mayRun({ words, visitId, at: at('09:14:00') });
beforeEach(() => jest.useFakeTimers({ now: NOON, doNotFake: ['nextTick'] }));
afterEach(() => jest.useRealTimers());

test.each([
  'Add a house note, the gate sticks', 'House note for Ada Example: the pump is on the left side', 'Waves, make a note that the dog is friendly',
  'Finish this visit. I used three ounces of Fixol', "I'm done with this visit", 'Mark this visit complete', 'Hey Waves, please close out the visit',
  'What did we do last month?', 'Does it rain today?', 'Which products did we use at the Example house?', 'Look up Ada Example',
])('a note, his finish and a look-up run: "%s"', (words) => { expect(runs(words)).toBe(true); });

test.each([
  'Email Ada Example that I finished the treatment', 'Send Ada Example an SMS saying the gate was open', 'Text Ada Example the gate was open', 'Call Ada Example',
  'Let Ada Example know we came', 'Tell the office to order Fixol', 'Shoot Ada Example a line', 'Move Ada Example to tomorrow at three', 'Book Ada for next Tuesday',
  'Cancel Ada Example', 'Take five gallons of Fixol off stock', 'Order Fixol', 'Charge the saved card', 'That photo is the gate', 'Label the photo termite tubes',
  'Nobody was home', 'The customer declined', 'SOS', 'Cancel the SOS', 'Undo', 'Take that back', "Don't send it", 'She wants the front yard done first', 'Can you move Ada',
])('anything else does not: "%s"', (words) => { expect(runs(words)).toBe(false); });

test.each([
  "What's my next stop?", 'How many stops are left?', 'Who called an hour ago?', 'Finish this visit and text Ada I am on my way', 'Finish this visit and email Ada Example the photos',
  'Add a note that I will be back in 20 minutes', 'Add a note that I am leaving', 'What is the last one?',
])('not with a word that points at that moment, or something for somebody: "%s"', (words) => { expect(runs(words)).toBe(false); });

test.each(['Finish this visit', 'Put a note on the house', 'What does she have?', 'Note for that customer: the gate sticks'])('with no visit open, "%s" does not run later', (words) => {
  expect(runs(words, null)).toBe(false);
});

test('of all changes the bar has, only a house note and the normal finish of his own visit may be proposed for late words', () => {
  const said = at('09:14:00'), earlier = () => ({ at: said, visitId: VISIT });
  const changes = [...actions].filter(([, action]) => action.approval).map(([name]) => name);
  expect(changes.length).toBeGreaterThan(100);
  expect(changes.filter((name) => !refusal(earlier(), { name, input: { appointment_id: VISIT } })).sort()).toEqual(['add_house_note', 'complete_visit']);
  for (const [input, visitId] of [[{ appointment_id: OTHER }, VISIT], [{ appointment_id: VISIT, outcome: 'customer_declined' }, VISIT], [{ appointment_id: VISIT }, undefined], [{}, undefined], [undefined, VISIT]]) {
    const words = { at: said, visitId };
    expect(refusal(words, { name: 'complete_visit', input })).toMatchObject({ code: 'said_earlier' });
    expect(words.refused).toBe(true);
  }
  expect(refusal({ at: null, visitId: VISIT }, { name: 'send_sms', input: {} })).toBeNull();
  expect(refusal(undefined, { name: 'send_sms', input: {} })).toBeNull();
});

test('a day later nothing runs, whatever he said: midnight in Florida counts, not in London', () => {
  const words = 'What did we use at the Example house?';
  expect(mayRun({ words, visitId: VISIT, at: at('00:01:00') })).toBe(true);
  expect(mayRun({ words, visitId: VISIT, at: Date.parse('2026-12-28T04:59:00Z') })).toBe(false);
});

test('he hears when he said it, and his words in full or not at all', () => {
  expect(sayAgain({ words: "What's my next stop?", at: at('09:14:00') })).toBe("From 9:14 AM, with no signal. You said: What's my next stop. Nothing was done. Say it again if you still want it.");
  expect(sayAgain({ words: 'word '.repeat(60), at: at('09:14:00') })).toBe('From 9:14 AM, with no signal. Nothing was done with that command. Say it again if you still want it.');
  expect(fromEarlier(at('09:14:00') - 24 * 60 * 60 * 1000, 'Done.')).toBe('From Sunday, 9:14 AM, with no signal. Done.');
});
