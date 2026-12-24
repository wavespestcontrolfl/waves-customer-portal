/** When confirm cards may end an ask bar question with no closing AI turn. */
const CardEnding = require('../services/intelligence-bar/card-ending');

const card = { round: 2, status: 'proposed' };
const base = { text: [{ type: 'text', text: CardEnding.MARK }], round: 2, activity: [card], results: [{ content: '{"status":"pending_confirmation"}' }] };
const ends = change => CardEnding.saysItAll({ ...base, ...change });
const preview = value => ({ results: [{ content: JSON.stringify(value) }] });

test('the model says the cards finish it, and every call of that turn became a card', () => {
  expect(ends()).toBe(true);
  expect(ends({ activity: [{ round: 1, status: 'done' }, card, card] })).toBe(true);
});

test.each([
  ['the model did not say so', { text: [{ type: 'text', text: 'Here is the card.' }] }],
  ['the model also said something', { text: [{ type: 'text', text: `${CardEnding.MARK} The number looks old.` }] }],
  ['no call ran', { activity: [] }],
  ['one call was refused', { activity: [card, { round: 2, status: 'error' }] }],
  ['a lookup or a direct save ran beside it', { activity: [card, { round: 2, status: 'done' }] }],
  ['a dictated amount must be read back', { readBack: 'Read the amount back.' }],
  ['the preview warns', preview({ warnings: ['Two customers share this number'] })],
  ['the card asks for a product first', preview({ preview: { preview: true, choose_product: true } })],
  ['the preview warns deeper down', preview({ preview: { visit: { schedule_conflict: true } } })],
])('the closing turn runs when %s', (_why, change) => { expect(ends(change)).toBe(false); });

test('an empty or false warning field is not a warning', () => {
  expect(ends(preview({ warnings: [], conflict: false, duplicate_of: null }))).toBe(true);
});

test('says how many cards wait, and keeps the mark from the operator', () => {
  const limits = { noteReply: jest.fn() };
  expect(CardEnding.closingWords(limits, 1, base)).toBe('Check the card, then tap Confirm.');
  expect(CardEnding.closingWords(limits, 3, base)).toBe('Check the 3 cards, then tap Confirm on each one.');
  expect(limits.noteReply).toHaveBeenCalledTimes(2); // the question is answered
  expect(CardEnding.closingWords(limits, 1, { ...base, text: [] })).toBeNull();
  expect(limits.noteReply).toHaveBeenCalledTimes(2);
  expect(CardEnding.withoutMark(`${CardEnding.MARK} Done.`)).toBe('Done.');
  expect(CardEnding.withoutMark(' as written ')).toBe(' as written ');
});
