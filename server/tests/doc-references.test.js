const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { missingReferences, newMisses, judgeMisses } = require('../../scripts/doc-references');

const CODE = {
  'server/index.js': `
    const petRoutes = require('./routes/pets');
    app.use('/api/pets', express.json({ limit: '1mb' }), petRoutes);
    app.use('/api/cats', require('./routes/cats'));
    app.use('/api/cats/guarded', require('./routes/cats').napGuard);
    app.use('/api/staff-cats', require('./routes/cats').staffRouter);
    // app.use('/api/old-cats', require('./routes/cats'));
    app.get('/api/health', (req, res) => res.json({ ok: true }));`,
  'server/routes/pets.js': `const router = express.Router(); router.get('/:id/photos', h); router.use('/toys', require('./toys')); module.exports = router;`,
  'server/routes/toys.js': `const router = express.Router();\nrouter.route('/squeaky').post(h);\n// router.get('/retired-toy', h);\nmodule.exports = router;`,
  'server/routes/cats.js': `const router = express.Router(); const staffRouter = express.Router();
    router.get('/naps', h); staffRouter.get('/logs', h);
    module.exports = router; module.exports.staffRouter = staffRouter; module.exports.napGuard = napGuard;`,
  'server/config/gates.js': `// GATE_GONE was switched off\nconst on = process.env.GATE_LIVE; const RETIRED = new Set(['GATE_STAYS_OFF']);`,
  'server/config/gate-names.json': '{ "GATE_LABEL_ONLY": "Old switch" }',
};

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-refs-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function missesFor(text, { doc = 'docs/guide.md', without = [] } = {}) {
  const repo = { ...CODE, [doc]: text };
  without.forEach((file) => delete repo[file]);
  for (const [file, body] of Object.entries(repo)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
  }
  return missingReferences(root, Object.keys(repo)).map((entry) => entry.replace(`${doc} :: `, ''));
}

test('a doc naming live files, routes and gates passes', () => {
  expect(missesFor(`\`server/routes/pets.js:12\`, \`pets.js\`, \`routes/pets.js\`, [me](./guide.md#top),
    \`GET /api/pets/:id/photos\`, \`/api/pets/{petId}/photos?size=1\`, \`/api/pets\`, \`POST /api/pets/toys/squeaky\`,
    \`/api/health\`, \`/api/pets/*\`, GATE_LIVE, GATE_NAME, \`GATE_LI*\``)).toEqual([]);
});

test('removing a file fails the docs that name it or link to it', () => {
  expect(missesFor('See `server/routes/dogs.js` and `dogs.js`.')).toEqual(['dogs.js', 'server/routes/dogs.js']);
  expect(missesFor('See `routes/dogs.js`, never the website\'s `src/lib/dogs.ts`.')).toEqual(['routes/dogs.js']);
  expect(missesFor('See [plan](old-plan.md).')).toEqual(['docs/old-plan.md']);
});

test('a route is looked for in its own router, not in any router with the same ending', () => {
  expect(missesFor('`GET /api/cats/:id/photos`')).toEqual(['/api/cats/:id/photos']);
  expect(missesFor('`GET /api/pets/naps`')).toEqual(['/api/pets/naps']);
});

test('only the router a mount names serves its routes, never a guard exported beside it', () => {
  expect(missesFor('`/api/cats/naps` `/api/staff-cats/logs`')).toEqual([]);
  expect(missesFor('`/api/cats/guarded/naps` `/api/cats/logs` `/api/staff-cats/naps`'))
    .toEqual(['/api/cats/guarded/naps', '/api/cats/logs', '/api/staff-cats/naps']);
});

test('a commented-out route or mount is gone', () => {
  expect(missesFor('`/api/pets/toys/retired-toy` `/api/old-cats/naps`')).toEqual(['/api/old-cats/naps', '/api/pets/toys/retired-toy']);
});

test.each([
  ['a comment', 'GATE_GONE'],
  ['a label list', 'GATE_LABEL_ONLY'],
  ['a list of retired gates', 'GATE_STAYS_OFF'],
])('a gate that only %s still names is gone', (_, gate) => {
  expect(missesFor(`Set \`${gate}=true\`.`)).toEqual([gate]);
});

test('a doc may name a removed thing where it says so, and history is not checked', () => {
  expect(missesFor('`server/routes/dogs.js` was retired 2026-08-10.')).toEqual([]);
  expect(missesFor('`server/routes/dogs.js`', { doc: 'docs/audits/dogs.md' })).toEqual([]);
  expect(missesFor('`server/routes/dogs.js`', { doc: 'docs/archive/dogs.md' })).toEqual([]);
  expect(missesFor(`Retired things live elsewhere.${' filler'.repeat(40)} \`server/routes/dogs.js\``)).toEqual(['server/routes/dogs.js']);
});

test('a dated note right after a ruling settles what the ruling names, and a later note does not', () => {
  const ruling = `Dogs are walked by \`server/routes/dogs.js\` (owner 2026-08-01). ${'They go out twice a day. '.repeat(12)}`;
  expect(missesFor(`${ruling}\n\nRetired 2026-08-10 (#12).`)).toEqual([]);
  expect(missesFor(`${ruling}\n\nCats stay in.\n\nRetired 2026-08-10 (#12).`)).toEqual(['server/routes/dogs.js']);
});

test('only misses outside the baseline fail', () => {
  expect(newMisses(['a.md :: x.js', 'a.md :: y.js'], ['a.md :: x.js', 'b.md :: y.js'])).toEqual(['a.md :: y.js']);
});

describe('who a miss belongs to', () => {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'x'); };
  const judge = (ref = 'refs/pull/7/merge') => judgeMisses({ root, env: { GITHUB_REF: ref }, baseline: [] });
  const CLASH = 'docs/guide.md :: server/routes/dogs.js';

  // main holds a clash two merged PRs made together, then a branch starts.
  beforeEach(() => {
    git('init', '-q', '-b', 'main');
    Object.entries(CODE).forEach(([file, body]) => write(file, body));
    write('docs/guide.md', 'See `server/routes/dogs.js`.');
    write('docs/cats.md', 'See `server/routes/cats.js`.');
    commit();
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-qb', 'work');
  });

  test('on main a clash is reported and never fails, so it cannot hold a release', () => {
    expect(judge('refs/heads/main')).toEqual({ own: [], onMain: [CLASH] });
  });

  test('a PR fails for the miss it makes, not for the one already on main', () => {
    fs.rmSync(path.join(root, 'server/routes/cats.js'));
    commit();
    expect(judge()).toEqual({ own: ['docs/cats.md :: server/routes/cats.js'], onMain: [CLASH] });
    expect(git('worktree', 'list').trim().split('\n')).toHaveLength(1);
  });

  test('a checkout without main reports the misses and blames nobody', () => {
    git('update-ref', '-d', 'refs/remotes/origin/main');
    expect(judge()).toEqual({ own: [], onMain: [CLASH] });
  });
});
