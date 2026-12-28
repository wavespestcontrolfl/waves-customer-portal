const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AREAS, areaForDate, areaOf, daily, score } = require('../../scripts/doc-audit');

let root;
// Git hooks export GIT_DIR and friends; a test repo must not inherit them.
const savedGit = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('GIT_')));
beforeAll(() => Object.keys(savedGit).forEach((key) => delete process.env[key]));
afterAll(() => Object.assign(process.env, savedGit));

const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' });

function merge(title, files, hoursAgo) {
  for (const [file, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
  }
  git('add', '-A');
  const date = new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString();
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--no-verify', '-m', title], {
    cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
  });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-audit-'));
  git('init', '-q', '-b', 'main');
  merge('start', {
    'server/index.js': '',
    'server/tips.js': 'const oldTipRate = 1; const tip_total = 2;',
    'server/bells.js': 'const bellLimit = 3;',
    'docs/tips.md': 'Tips use `oldTipRate` and `tip_total` in `server/tips.js`.',
    'docs/bells.md': 'Bells live in `server/bells.js`.',
  }, 24 * 10);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('a name the last merges took out of the code is listed with the doc that still uses it', () => {
  merge('Tips by hour', { 'server/tips.js': 'const tip_total = 2;' }, 2);
  expect(daily(root, 26)).toMatchObject({ merges: 1, lost: ['oldTipRate :: docs/tips.md'] });
  expect(daily(root, 1)).toMatchObject({ merges: 0, lost: [] });
});

test.each([
  ['moved to another file', { 'server/rates.js': 'const oldTipRate = 1;' }],
  ['is now the name of a file', { 'server/oldTipRate.js': '' }],
  ['is only used by a test', { 'server/tests/tips.test.js': 'oldTipRate();' }],
  ['is called retired by the doc', { 'docs/tips.md': 'The old `oldTipRate` was retired.' }],
])('a removed name is not listed when it %s', (_, files) => {
  merge('Tips by hour', { 'server/tips.js': 'const tip_total = 2;', ...files }, 2);
  expect(daily(root, 26).lost).toEqual([]);
});

test('a merge that announces a changed rule is listed when it left the doc alone', () => {
  merge('Bells no longer ring at night (#5)', { 'server/bells.js': 'const bellLimit = 4;' }, 3);
  merge('Repair a typo (#6)', { 'server/bells.js': 'const bellLimit = 5;' }, 2);
  merge('Bells stop at noon (#7)', { 'server/bells.js': 'const bellLimit = 6;', 'docs/bells.md': 'Bells in `server/bells.js` stop at noon.' }, 1);
  const { changes } = daily(root, 26);
  expect(changes).toHaveLength(1);
  expect(changes[0]).toMatch(/Bells no longer ring at night \(#5\) :: docs\/bells\.md$/);
});

test('the score compares today with a week ago and leaves no extra worktree', () => {
  fs.rmSync(path.join(root, 'server/bells.js'));
  merge('Remove bells', {}, 2);
  expect(score(root)).toEqual({ now: 1, weekAgo: 0 });
  expect(git('worktree', 'list').trim().split('\n')).toHaveLength(1);
});

test('ten weeks in a row cover every area once, and a week keeps its area', () => {
  const week = (n) => areaForDate(new Date(Date.UTC(2027, 0, 3 + 7 * n, 9)));
  expect(new Set(Array.from({ length: AREAS.length }, (_, n) => week(n))).size).toBe(AREAS.length);
  expect(areaOf('docs/lawn-material-audit.md')).toBe('Lawn, plants and pests');
  expect(areaOf('docs/merge-lock.md')).toBe('How we work and shared lists');
});
