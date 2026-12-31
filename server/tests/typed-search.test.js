const { readTypedSearch } = require('../services/typed-search');

const PHRASES = [['missed', /\bmissed(?: calls?)?\b/i]];
const read = (raw) => {
  const { found, period, text } = readTypedSearch(raw, PHRASES, { today: '2026-12-29' });
  return [Boolean(found.missed), period.from, period.to, text];
};

test.each([
  ['missed calls last week from pat', [true, '2026-12-21', '2026-12-27', 'from pat']],
  ['"missed" gate', [false, null, null, 'gate missed']],
  ['"last week" missed', [true, null, null, 'last week']],
  ['pat 5"', [false, null, null, 'pat 5']],
])('%s: words in quotes are only text', (raw, expected) => {
  expect(read(raw)).toEqual(expected);
});
