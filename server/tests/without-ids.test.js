const { withoutIds } = require('./helpers/without-ids');

test('a chance "4821" inside an id or a version stamp is set aside; one in the text, or in a longer or shorter run, is kept', () => {
  expect(withoutIds({ version: '81e42856a6f2bea2e63e48210f2448ac', id: '48210000-0000-4000-8000-000000000000' })).toBe('{"version":"<id>","id":"<id>"}');
  const [sha1, sha256] = ['4821e42856'.repeat(4), '4821e428'.repeat(8)];
  expect(withoutIds({ sha1, sha256, at: '2026-12-30T04:48:21.482Z' })).toBe('{"sha1":"<id>","sha256":"<id>","at":"<id>"}');
  for (const text of ['gate code 4821', '4821e42856a6f2bea2e63e0f2448ac', '481e42856a6f2bea2e63e48210f2448ac']) expect(withoutIds(text)).toBe(text);
});

// A full run failed on December 30: the alert's clock stamp was 1798656782654, which holds the gate code 5678.
test('an alert\'s clock stamp is set aside, but a code anywhere else is still found', () => {
  const alert = (metadata) => withoutIds({ title: 'Check the gate code', metadata });
  expect(alert({ dedupeVersion: '1798656782654' })).not.toContain('5678');
  expect(alert({ dedupeVersion: '5678' })).toContain('5678');
  expect(alert({ dedupeVersion: 'code-5678' })).toContain('5678');
  expect(alert({ dedupeVersion: '1798656782654', note: '1798656782654' })).toContain('5678');
});
