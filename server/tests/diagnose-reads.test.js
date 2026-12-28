// Whether a saved Diagnose read counts as right, by the owner's name for it.
jest.mock('../models/db', () => jest.fn());
const { wasRight } = require('../services/diagnose-reads');

const read = (over) => ({ shows: 'problem', opened: null, shown: [{ slug: 'ghost-ant' }, { slug: 'pharaoh-ant' }], owner_slug: 'ghost-ant', ...over });
test.each([
  ['the right name was on the list', {}, true],
  ['another name was only looked at', { tapped: 'pharaoh-ant' }, true],
  ['the right name was not on the list', { owner_slug: 'other' }, false],
  ['nothing was wrong, and it named a problem', { owner_slug: 'nothing' }, false],
  ['another name opened by itself', { opened: 'pharaoh-ant' }, false],
  ['the right name opened by itself', { opened: 'ghost-ant' }, true],
  ['another name\'s product was put on the visit', { shown: [{ slug: 'ghost-ant', used: false }, { slug: 'pharaoh-ant', used: true }] }, false],
  ['it saw nothing wrong and nothing was', { shows: 'nothing_wrong', shown: [], owner_slug: 'nothing' }, true],
  ['it saw nothing wrong and there was a problem', { shows: 'nothing_wrong', shown: [], owner_slug: 'other' }, false],
  ['the owner has not named it', { owner_slug: null }, null],
  ['the owner was not sure', { owner_slug: 'not-sure' }, null],
])('%s: %j is %s', (_what, over, right) => {
  expect(wasRight(read(over))).toBe(right);
});
