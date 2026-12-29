const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AREAS, areaForDate, areaOf, checkBranch, daily, score } = require('../../scripts/doc-audit');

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

test('gone files are listed newest removal first, once for each doc, with the date and the commit', () => {
  // Five on one day: were commits of a day sorted by their hash, this order would come out by luck only.
  const names = ['one', 'two', 'three', 'four', 'five'];
  const file = (name) => `server/old/${name}.js`;
  merge('Add', { ...Object.fromEntries(names.map((name) => [file(name), ''])), 'docs/old.md': `Uses \`one.js\` and ${names.map((name) => `\`${file(name)}\``).join(', ')}.` }, 72);
  names.forEach((name, minutes) => {
    fs.rmSync(path.join(root, file(name)));
    merge(`Remove ${name}`, {}, 2 - minutes / 60);
  });
  const listed = daily(root, 1).missing.filter((line) => line.startsWith('docs/old.md'));
  expect(listed.map((line) => line.match(/(\w+)\.js \(removed \d{4}-\d{2}-\d{2} [0-9a-f]+\)$/)[1])).toEqual([...names].reverse());
});

test('the areas come round once each, and a week keeps its area', () => {
  const week = (n) => areaForDate(new Date(Date.UTC(2027, 0, 3 + 7 * n, 9)));
  expect(new Set(Array.from({ length: AREAS.length }, (_, n) => week(n))).size).toBe(AREAS.length);
  expect(areaOf('docs/lawn-material-audit.md')).toBe('Lawn, plants and pests');
  expect(areaOf('docs/admin-notifications.md')).toBe('Admin alerts');
  expect(areaOf('docs/email-reply-pricing-clauses.md')).toBe('Email replies and texts');
  expect(areaOf('docs/merge-lock.md')).toBe('How we work and shared lists');
});

describe('what a doc job may change', () => {
  const RULING = '- Tips are split by hour (owner 2026-10-12, "never by job").\n  It covers both crews.';
  const branch = (files) => {
    const main = git('rev-parse', 'HEAD').trim();
    merge('job', files, 0);
    git('update-ref', 'refs/remotes/origin/main', main);
    return checkBranch(root);
  };
  beforeEach(() => merge('Rules', { 'docs/tips.md': `# Tips\n\nPaid on Friday.\n\n${RULING}\n`, 'docs/pay.md': '# Pay\n' }, 1));

  test('a corrected fact, a rewrapped ruling and a ruling moved whole all pass', () => {
    expect(branch({ 'docs/tips.md': `# Tips\n\nPaid on Monday.\n\n${RULING.replace('\n  ', ' ')}\n` })).toEqual({ notDocs: [], rulings: [] });
    expect(branch({ 'docs/tips.md': '# Tips\n', 'docs/pay.md': `# Pay\n\n${RULING}\n` })).toEqual({ notDocs: [], rulings: [] });
  });

  test.each([
    ['dropped', ''],
    ['softened', RULING.replace('never', 'usually not')],
    ['given a new date', RULING.replace('2026-10-12', '2026-10-13')],
    ['changed in the words around it', RULING.replace('both crews', 'one crew')],
    ['added to inside', RULING.replace('\n  It', '\n  This is history now. It')],
    ['given an exception at its end', `${RULING} Except for new crews.`],
    ['given a remark in front', RULING.replace('- Tips', '- Formerly: Tips')],
  ])('a ruling that is %s is caught', (_, text) => {
    const { rulings } = branch({ 'docs/tips.md': `# Tips\n\nPaid on Friday.\n\n${text}\n` });
    expect(rulings.length).toBeGreaterThan(0);
  });

  test('a ruling moved to the archive, where agents ignore it, is caught', () => {
    expect(branch({ 'docs/tips.md': '# Tips\n', 'docs/archive/tips.md': `# Tips\n\n${RULING}\n` }).rulings).not.toEqual([]);
  });

  describe('a file name inside a ruling', () => {
    const BODY = 'module.exports = function splitTipsByHour(tips, hours) {\n  return tips / hours;\n};\n'.repeat(4);
    const CITED = '- Tips are split by `server/pay/tips-split.js`, on at 9 with `GATE_TIPS` (owner 2026-10-12).';
    const page = (text) => ({ 'docs/tips.md': `# Tips\n\n${text}\n` });
    // main holds the ruling, then moves the file twice and deletes another.
    beforeEach(() => {
      merge('Split', { 'server/pay/tips-split.js': BODY, 'server/pay/gone.js': 'gone();', 'server/pay/live.js': 'live();', ...page(CITED) }, 5);
      for (const [from, to] of [['server/pay/tips-split.js', 'server/pay/split.js'], ['server/pay/split.js', 'server/wages/tip-shares.js']]) {
        fs.rmSync(path.join(root, from));
        merge('Move', { [to]: BODY }, 4);
      }
      fs.rmSync(path.join(root, 'server/pay/gone.js'));
      merge('Delete', {}, 3);
    });

    test.each(['server/wages/tip-shares.js', 'tip-shares.js'])('may become the name the file has now: %s', (name) => {
      expect(branch(page(CITED.replace('server/pay/tips-split.js', name))).rulings).toEqual([]);
    });

    test.each([
      ['a file it was not moved to', (text) => text.replace('server/pay/tips-split.js', 'server/pay/live.js')],
      ['a name the file had in between', (text) => text.replace('tips-split.js', 'split.js')],
      ['the right name and another number', (text) => text.replace('server/pay/tips-split.js', 'server/wages/tip-shares.js').replace('9', '10')],
      ['the right name and another gate', (text) => text.replace('server/pay/tips-split.js', 'server/wages/tip-shares.js').replace('GATE_TIPS', 'GATE_WAGES')],
      ['the right name and another date', (text) => text.replace('server/pay/tips-split.js', 'server/wages/tip-shares.js').replace('10-12', '10-13')],
      ['the right name and a new sentence', (text) => `${text.replace('server/pay/tips-split.js', 'server/wages/tip-shares.js')} Only on Friday.`],
    ])('may not become %s', (_, edit) => {
      expect(branch(page(edit(CITED))).rulings).not.toEqual([]);
    });

    test.each([
      ['../server/wages/tip-shares.js', true], ['../../server/wages/tip-shares.js', false],
      ['../tip-shares.js', false], ['tip-shares.js', false], ['server/wages/tip-shares.js', false],
    ])('in a link must be the exact path from the folder of its doc: %s', (link, allowed) => {
      const cited = '- Tips are split by [the code](../server/pay/tips-split.js) (owner 2026-10-12).';
      merge('Link', page(cited), 1);
      expect(branch(page(cited.replace('../server/pay/tips-split.js', link))).rulings.length === 0).toBe(allowed);
    });

    test('stays when the moved file was deleted and its name went to another file', () => {
      fs.rmSync(path.join(root, 'server/wages/tip-shares.js'));
      merge('Drop', {}, 2);
      merge('Reuse', { 'server/wages/tip-shares.js': 'somethingElse();' }, 1);
      expect(branch(page(CITED.replace('server/pay/tips-split.js', 'server/wages/tip-shares.js'))).rulings).not.toEqual([]);
    });

    test('stays when a short name could mean a deleted file too', () => {
      merge('Twin', { 'client/tips-split.js': 'twin();', ...page(CITED.replace('server/pay/', '')) }, 2);
      fs.rmSync(path.join(root, 'client/tips-split.js'));
      merge('Drop', {}, 1);
      expect(branch(page(CITED.replace('server/pay/tips-split.js', 'tip-shares.js'))).rulings).not.toEqual([]);
    });

    test.each(['gone.js', 'live.js'])('stays when the file was deleted or is still there: %s', (name) => {
      const cited = CITED.replace('tips-split.js', name);
      merge('Cite', page(cited), 1);
      expect(branch(page(cited.replace(`server/pay/${name}`, 'server/wages/tip-shares.js'))).rulings).not.toEqual([]);
    });
  });

  test('a change to code is caught', () => {
    expect(branch({ 'server/bells.js': 'const bellLimit = 9;' }).notDocs).toEqual(['server/bells.js']);
  });
});
