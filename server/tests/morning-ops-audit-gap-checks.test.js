// "Finished code not live" (owner 2026-12-21): the rules that need no database.
const { checkCodeNotLive } = require('../services/morning-ops-audit-gap-checks');
const { _private: { runCheck } } = require('../services/morning-ops-audit-checks');

const NOW = new Date('2026-12-18T10:30:00Z'); // 5:30 AM ET
const NEWEST = 'b'.repeat(40);

function github({ ahead = 0, files = [], commits = [{ sha: NEWEST }] }) {
  const calls = [];
  const get = async (path, params) => {
    calls.push([path, params]);
    return path.endsWith('/commits') ? commits : { ahead_by: ahead, files: files.map((filename) => ({ filename })) };
  };
  return { get, calls };
}
const check = (state) => checkCodeNotLive(NOW, { running: 'a'.repeat(40), get: github(state).get });

test('names merged code that has waited over 3 hours', async () => {
  const { get, calls } = github({ ahead: 2, files: ['docs/notes.md', 'server/index.js'] });
  const { items } = await checkCodeNotLive(NOW, { running: 'a'.repeat(40), get });
  expect(items).toEqual([expect.objectContaining({
    key: 'code-not-live:bbbbbbbbbb', bucket: 'adam', urgent48h: true, title: '2 finished code changes are not live',
  })]);
  expect(calls[0][1]).toMatchObject({ sha: 'main', until: '2026-12-18T07:30:00.000Z' });
  expect(calls[1][0]).toContain(`/compare/${'a'.repeat(40)}...${NEWEST}`);
});

test('stays quiet when the newest code is running', async () => {
  expect((await check({ ahead: 0, files: [] })).items).toEqual([]);
});

test('stays quiet for a change that is never deployed, unless GitHub cut the file list short', async () => {
  const docs = (n) => Array.from({ length: n }, (_, i) => `ios/File${i}.swift`);
  expect((await check({ ahead: 1, files: docs(2) })).items).toEqual([]);
  expect((await check({ ahead: 1, files: docs(300) })).items).toHaveLength(1);
});

test.each([
  ['the running version is unknown', { running: '', get: github({}).get }],
  ['GitHub fails', { running: 'a', get: async () => { throw new Error('GitHub API returned HTTP 500'); } }],
  ['GitHub sends no commit', { running: 'a', get: github({ commits: [] }).get }],
  ['GitHub sends no comparison', { running: 'a', get: async (path) => (path.endsWith('/commits') ? [{ sha: NEWEST }] : {}) }],
])('reads "did not report" when %s', async (_label, opts) => {
  const result = await runCheck('code_not_live', 'Finished code not live', () => checkCodeNotLive(NOW, opts));
  expect(result).toMatchObject({ ok: false, error: 'did not report' });
});
