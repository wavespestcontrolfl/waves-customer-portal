const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  DEFAULT_VITEST_MAX_WORKERS,
  parseArgs,
  jestRunArgs,
  parseNonNegativeInt,
  parsePositiveInt,
  splitChangedFiles,
  extractSearchBasenames,
  findBasenameMatches,
  normalizeServerTests,
  normalizeClientTests,
  listClientRelated,
  selectLocalClientSuites,
  selectLocalServerSuites,
  buildVitestRelatedArgs,
  buildVitestRunArgs,
  resolveVitestRunner,
  checkWorktreeMatchesHead,
} = require('../../scripts/run-related-tests');

describe('run-related-tests', () => {
  test('GitHub runs three workers with the long timeout; a local run stays in one process', () => {
    expect(jestRunArgs(['a.test.js'], true)).toEqual(['--ci', '--maxWorkers=3', '--testTimeout=15000', 'a.test.js']);
    expect(jestRunArgs(['a.test.js'], false)).toEqual(['--runInBand', 'a.test.js']);
  });

  test('--strict fails when the check cannot compare the push; without it the push goes on', () => {
    const run = (...flags) => spawnSync(process.execPath, [
      path.resolve(__dirname, '../../scripts/run-related-tests.js'), ...flags, '--base', 'no-such-ref', '--head', 'HEAD',
    ], { encoding: 'utf8' });
    expect(parseArgs(['--strict']).strict).toBe(true);
    expect(parseArgs([]).strict).toBe(false);
    expect(run('--strict').status).toBe(1);
    expect(run().status).toBe(0);
  });

  test('splits server/scripts from client/src and skips generic/test basenames', () => {
    const changed = [
      'server/services/billing-core.js',
      'scripts/check-pr-file-overlap.js',
      'server/tests/billing-core.test.js',
      'client/src/pages/admin/index.jsx',
      'client/src/pages/admin/QuotesPage.jsx',
      'docs/lock-order.md',
    ];
    expect(splitChangedFiles(changed)).toEqual({
      serverSide: [
        'server/services/billing-core.js',
        'scripts/check-pr-file-overlap.js',
        'server/tests/billing-core.test.js',
      ],
      clientSide: [
        'client/src/pages/admin/index.jsx',
        'client/src/pages/admin/QuotesPage.jsx',
      ],
    });
    expect(extractSearchBasenames(changed)).toEqual([
      'QuotesPage.jsx',
      'billing-core.js',
      'check-pr-file-overlap.js',
    ]);
  });

  test('finds source-text guard tests referencing changed file basenames', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-tests-'));
    try {
      const a = path.join(tmp, 'guard.test.js');
      const b = path.join(tmp, 'other.test.js');
      fs.writeFileSync(a, "const src = fs.readFileSync('billing-core.js', 'utf8');");
      fs.writeFileSync(b, 'expect(1).toBe(1);');
      expect(findBasenameMatches(['billing-core.js'], [a, b])).toEqual([a]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('normalizeServerTests excludes client tests and skips db.test.js without DATABASE_URL', () => {
    const repoRoot = path.resolve(__dirname, '../..');
    const unit = path.join(repoRoot, 'server/tests/changed-complexity.test.js');
    const db = path.join(repoRoot, 'server/tests/admin-compliance-check-limits-arena.db.test.js');
    const clientTest = path.join(repoRoot, 'client/src/pages/admin/CustomersPageV2.test.jsx');
    expect(normalizeServerTests([unit, 'server/tests/changed-complexity.test.js', db, clientTest], repoRoot, false))
      .toEqual(['tests/changed-complexity.test.js']);
    expect(normalizeServerTests([unit, db], repoRoot, true))
      .toEqual(['tests/admin-compliance-check-limits-arena.db.test.js', 'tests/changed-complexity.test.js']);
    expect(normalizeClientTests([unit, clientTest], repoRoot))
      .toEqual(['src/pages/admin/CustomersPageV2.test.jsx']);
  });

  test('buildVitestRelatedArgs and buildVitestRunArgs cap workers and checkWorktreeMatchesHead enforces clean HEAD', () => {
    expect(buildVitestRelatedArgs(['src/App.jsx'])).toEqual([
      'related', '--run', '--passWithNoTests', `--maxWorkers=${DEFAULT_VITEST_MAX_WORKERS}`, 'src/App.jsx',
    ]);
    expect(buildVitestRunArgs(['src/App.test.jsx'], 3)).toEqual(['run', '--maxWorkers=3', 'src/App.test.jsx']);
    expect(parseNonNegativeInt('0', 40)).toBe(0);
    expect(parseNonNegativeInt('', 40)).toBe(40);
    expect(parseNonNegativeInt('bad', 40)).toBe(40);
    expect(parsePositiveInt('0', 2)).toBe(2);
    expect(parsePositiveInt('4', 2)).toBe(4);
    expect(checkWorktreeMatchesHead('abc123', 'abc123', '')).toEqual({ ok: true, reason: '' });
    expect(checkWorktreeMatchesHead('abc123', 'def456', '').ok).toBe(false);
    expect(checkWorktreeMatchesHead('abc123', 'abc123', ' M server/a.js\n').ok).toBe(false);
  });

  test('selectLocalServerSuites keeps full set under cap and prioritizes changed + basename matches on fan-out', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-cap-'));
    try {
      const testsDir = path.join(tmp, 'server', 'tests');
      fs.mkdirSync(testsDir, { recursive: true });
      const files = [];
      for (let i = 0; i < 6; i += 1) {
        const rel = `server/tests/suite-${i}.test.js`;
        fs.writeFileSync(path.join(tmp, rel), 'test("ok", () => {});');
        files.push(path.join(tmp, rel));
      }

      // Under cap: returns every matched suite without truncating
      const under = selectLocalServerSuites({
        serverSide: ['server/services/core.js'],
        byJest: files.slice(0, 3),
        byGrep: [files[3]],
        maxSuites: 5,
        repoRoot: tmp,
        hasDatabaseUrl: false,
      });
      expect(under.truncated).toBe(false);
      expect(under.totalMatched).toBe(4);
      expect(under.suites).toHaveLength(4);

      // Over cap: runs directly changed test + basename match instead of full transitive blast
      const over = selectLocalServerSuites({
        serverSide: ['server/services/core.js', 'server/tests/suite-5.test.js'],
        byJest: files,
        byGrep: [files[2], files[4]],
        maxSuites: 2,
        repoRoot: tmp,
        hasDatabaseUrl: false,
      });
      expect(over.truncated).toBe(true);
      expect(over.totalMatched).toBe(6);
      expect(over.suites).toEqual(['tests/suite-5.test.js', 'tests/suite-2.test.js']);

      // Over cap with no changed/grep tests falls back to first maxSuites of transitive set
      const fallback = selectLocalServerSuites({
        serverSide: ['server/services/core.js'],
        byJest: files,
        byGrep: [],
        maxSuites: 2,
        repoRoot: tmp,
        hasDatabaseUrl: false,
      });
      expect(fallback.truncated).toBe(true);
      expect(fallback.suites).toEqual(['tests/suite-0.test.js', 'tests/suite-1.test.js']);

      // Directly changed test files still run even if Jest discovery returns empty
      const changedOnly = selectLocalServerSuites({
        serverSide: ['server/tests/suite-5.test.js'],
        byJest: [],
        byGrep: [],
        maxSuites: 2,
        repoRoot: tmp,
        hasDatabaseUrl: false,
      });
      expect(changedOnly.truncated).toBe(false);
      expect(changedOnly.suites).toEqual(['tests/suite-5.test.js']);

      // maxSuites=0 disables truncation
      const unlimited = selectLocalServerSuites({
        serverSide: ['server/services/core.js'],
        byJest: files,
        byGrep: [],
        maxSuites: 0,
        repoRoot: tmp,
        hasDatabaseUrl: false,
      });
      expect(unlimited.truncated).toBe(false);
      expect(unlimited.suites).toHaveLength(6);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('listClientRelated follows imports, mocks and the shared setup file to the tests they reach', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-client-'));
    const src = path.join(tmp, 'client', 'src');
    const write = (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
      fs.writeFileSync(path.join(src, rel), text);
    };
    const find = (rel, kind) => listClientRelated([`client/src/${rel}`], tmp)[kind].map((f) => path.relative(src, f)).sort();
    const related = (rel) => find(rel, 'related');
    try {
      write('lib/price.js', 'export const price = 1;');
      write('ui/Box.jsx', "import { price } from '../lib/price';");
      write('ui/index.js', "export { Box } from './Box';");
      write('pages/Page.jsx', "const Box = lazy(() => import('../ui'));");
      write('pages/Page.test.jsx', "import Page from './Page';");
      write('lib/mocked.test.js', "vi.mock('./price.js', () => ({}));");
      write('lib/other.test.js', "import { it } from 'vitest';");
      write('polyfill.js', '');
      write('test-setup.js', "import './polyfill';");

      expect(related('lib/price.js')).toEqual(['lib/mocked.test.js', 'pages/Page.test.jsx']);
      expect(related('lib/other.test.js')).toEqual(['lib/other.test.js']);
      expect(related('polyfill.js')).toEqual(['lib/mocked.test.js', 'lib/other.test.js', 'pages/Page.test.jsx']);

      expect(find('lib/price.js', 'direct')).toEqual(['lib/mocked.test.js']);
      expect(find('pages/Page.jsx', 'direct')).toEqual(['pages/Page.test.jsx']); // imported without its extension
      expect(find('test-setup.js', 'direct')).toEqual([]); // every test loads it, so it says nothing about which to run
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('selectLocalClientSuites runs every related file at the cap, and the edited, same-name and importing ones above it', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-client-cap-'));
    try {
      const files = [0, 1, 2, 3, 4].map((i) => path.join(tmp, 'client', 'src', `view-${i}.test.jsx`));
      fs.mkdirSync(path.dirname(files[0]), { recursive: true });
      files.forEach((f) => fs.writeFileSync(f, 'test("ok", () => {});'));
      const select = (maxSuites) => selectLocalClientSuites({
        clientSide: ['client/src/Card.jsx', 'client/src/view-3.test.jsx'], related: files, direct: [files[2]], byGrep: [files[1]], maxSuites, repoRoot: tmp,
      });

      expect(select(5)).toMatchObject({ truncated: false, totalMatched: 5 });
      expect(select(4)).toEqual({ truncated: true, totalMatched: 5, suites: ['src/view-3.test.jsx', 'src/view-1.test.jsx', 'src/view-2.test.jsx'] });
      expect(select(0)).toMatchObject({ truncated: false, totalMatched: 5 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('resolveVitestRunner uses jest-slot --vitest locally when supported and falls back on CI or older slot', () => {
    const clientDir = '/repo/client';
    const vitestBin = '/repo/client/node_modules/.bin/vitest';
    const slotBin = '/home/u/.claude/bin/jest-slot';
    const stubFind = (present) => (cands) => cands.find((c) => present.includes(c)) || null;

    expect(resolveVitestRunner(clientDir, {
      repoRoot: '/repo',
      homeDir: '/home/u',
      isCI: false,
      disableSlot: false,
      findBin: stubFind([vitestBin, slotBin]),
      readFile: () => 'is_vitest = args[0] == "--vitest"',
    })).toEqual({ bin: slotBin, prefixArgs: ['--vitest'], label: 'jest-slot --vitest' });

    expect(resolveVitestRunner(clientDir, {
      repoRoot: '/repo',
      homeDir: '/home/u',
      isCI: true,
      disableSlot: false,
      findBin: stubFind([vitestBin, slotBin]),
      readFile: () => '--vitest',
    })).toEqual({ bin: vitestBin, prefixArgs: [], label: 'vitest' });

    expect(resolveVitestRunner(clientDir, {
      repoRoot: '/repo',
      homeDir: '/home/u',
      isCI: false,
      disableSlot: true,
      findBin: stubFind([vitestBin, slotBin]),
      readFile: () => '--vitest',
    })).toEqual({ bin: vitestBin, prefixArgs: [], label: 'vitest' });

    expect(resolveVitestRunner(clientDir, {
      repoRoot: '/repo',
      homeDir: '/home/u',
      isCI: false,
      disableSlot: false,
      findBin: stubFind([vitestBin, slotBin]),
      readFile: () => 'legacy jest-slot without vitest flag',
    })).toEqual({ bin: vitestBin, prefixArgs: [], label: 'vitest' });

    expect(resolveVitestRunner(clientDir, {
      repoRoot: '/repo',
      homeDir: '/home/u',
      isCI: false,
      disableSlot: false,
      findBin: stubFind([]),
    })).toBeNull();
  });
});
