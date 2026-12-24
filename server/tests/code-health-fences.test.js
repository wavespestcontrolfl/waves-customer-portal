'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
  ADVICE, CACHE_FILE, isRuntimeFile, layerInversions, analyzeSource, diffLayerInversions, diffCodeSimilarity, runCodeHealth,
} = require('../../scripts/lib/code-health-fences');
const { runAiFenceChecks } = require('../../scripts/check-ai-fences');
const { findDuplicates } = require('../../scripts/audit-code-similarity');
const { auditLayers, findCycles } = require('../../scripts/audit-layer-graph');

const found = (file, src, aliases) => layerInversions(file, analyzeSource(src, file).imports, aliases).map((v) => `${v.rule} ${v.kind}`);

describe('layer direction rules', () => {
  test.each([
    ['client/src/lib/a.js', "import x from '../../../server/config/models';", 'no-cross-side load-time'],
    ['server/routes/a.js', "const x = require('../../client/src/lib/timezone');", 'no-cross-side load-time'],
    ['shared/a.cjs', "const x = require('../server/services/b');", 'no-package-leak load-time'],
    ['packages/p/index.js', "export * from '../../client/src/lib/b';", 'no-package-leak load-time'],
    ['server/utils/a.js', "const x = require('../services/b');", 'no-low-to-service load-time'],
    ['server/config/a.js', "function f() { return require('../services/b'); }", 'no-low-to-service lazy'],
    ['server/knexfile.js', "require('./services/b');", 'no-low-to-service load-time'],
    ['server/services/logger.js', "require('./b');", 'no-low-to-service load-time'],
    ['server/services/deep/a.js', "const f = () => require('../../routes/b');", 'no-service-to-http lazy'],
    ['client/src/hooks/a.js', "export { b } from '../pages/admin/B';", 'no-client-low-to-pages load-time'],
    ['client/src/components/ui/a.jsx', "import B from '../../pages/B';", 'no-client-low-to-pages load-time'],
  ])('%s: %s', (file, src, expected) => {
    expect(found(file, src)).toEqual([expected]);
  });

  test.each([
    ['server/utils/a.js', "require('../services/logger');"],
    ['server/utils/a.js', "require('../services/logger.js');"],
    ['server/services/scheduler.js', "require('../routes/b');"],
    ['client/src/lib/adminRoutePreload.js', "import B from '../pages/B';"],
    ['client/src/lib/a.js', "const load = () => import('../pages/B');"],
    ['client/src/lib/a.ts', "import type { B } from '../pages/B';"],
    ['server/newfolder/a.js', "require('../services/b'); require('../routes/b');"],
    ['server/routes/a.js', "require('../services/b');"],
    ['client/src/components/admin/a.jsx', "import B from '../../pages/B';"],
    ['server/utils/a.js', "require('express'); require('@waves/lawn-cost-floor');"],
  ])('%s may hold %s', (file, src) => {
    expect(found(file, src)).toEqual([]);
  });

  test('Vite aliases are followed, and tests, migrations and scripts are out of scope', () => {
    expect(found('client/src/lib/a.js', "import x from '@odd';", new Map([['@odd', 'server/config/x.cjs']]))).toEqual(['no-cross-side load-time']);
    expect(['server/tests/a.js', 'client/src/lib/a.test.jsx', 'server/models/migrations/a.js', 'server/scripts/a.js', 'packages/p/scripts/a.js', 'shared/a.json'].filter(isRuntimeFile)).toEqual([]);
    expect(isRuntimeFile('server/services/a.js')).toBe(true);
  });

  test('cycles are groups of files that load each other', () => {
    expect(findCycles(new Map([['a', ['b']], ['b', ['c']], ['c', ['a', 'd']], ['d', []]]))).toEqual([['a', 'b', 'c']]);
  });
});

const body = ({ name = 'total', row = 'row', word = 'open', key = 'amount' } = {}) => `function ${name}(${row}s) {
  // adds up the rows
  let sum = 0;
  for (const ${row} of ${row}s) {
    if (${row}.status !== '${word}') continue;
    if (!${row}.${key}) {
      continue;
    }
    sum += Number(${row}.${key});
  }
  return Math.round(sum * 100) / 100;
}
module.exports = { ${name} };
`;

describe('function hashing', () => {
  const hashes = (src) => analyzeSource(src, 'server/services/a.js').fns[0];

  test('a renamed function with other spacing and comments is identical', () => {
    const other = body({ name: 'sumUp' }).replace('// adds up the rows', '/* something else */').replace('let sum = 0;', 'let   sum = 0;\n');
    expect(hashes(other).exactHash).toBe(hashes(body()).exactHash);
  });

  test('other local names and text are the same shape; other property names are not', () => {
    const [a, b, c] = [body(), body({ row: 'item', word: 'paid' }), body({ key: 'price' })].map(hashes);
    expect(b.exactHash).not.toBe(a.exactHash);
    expect(b.shapeHash).toBe(a.shapeHash);
    expect(c.shapeHash).not.toBe(a.shapeHash);
  });

  test('a call to a different helper is not the same shape', () => {
    expect(hashes(body().replace('Math.round(', 'toCents(')).shapeHash).not.toBe(hashes(body()).shapeHash);
  });

  test('short functions, comment padding and broken files give nothing', () => {
    expect(analyzeSource('function a() { return 1; }', 'server/a.js').fns).toEqual([]);
    expect(analyzeSource(`function a() {\n${'// note\n'.repeat(12)}return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30];\n}`, 'server/a.js').fns).toEqual([]);
    expect(analyzeSource('function (', 'server/a.js')).toEqual({ imports: [], fns: [] });
  });
});

describe('merge-base comparison in a real repository', () => {
  let tmp; let savedEnv;
  const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const git = (...args) => execFileSync('git', args, { cwd: tmp, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.writeFileSync(path.join(tmp, rel), text); };
  const commit = () => { git('add', '-A'); git('commit', '--no-verify', '-m', 'x'); };
  const copies = (opts) => diffCodeSimilarity(tmp, 'main', 'HEAD', { env: cleanEnv(), ...opts });
  const inversions = () => diffLayerInversions(tmp, 'main', 'HEAD', cleanEnv());
  const cacheFile = () => path.join(tmp, '.git', CACHE_FILE);
  const base = (files) => { Object.entries(files).forEach(([f, text]) => write(f, text)); commit(); git('checkout', '-q', '-b', 'feat/x'); };

  beforeEach(() => {
    savedEnv = { CI: process.env.CI, GITHUB_ACTIONS: process.env.GITHUB_ACTIONS };
    delete process.env.CI; delete process.env.GITHUB_ACTIONS;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-code-health-'));
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 'test@waves.local'); git('config', 'user.name', 'Test');
  });
  afterEach(() => {
    Object.entries(savedEnv).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('only a newly added wrong-way import is reported', () => {
    base({ 'server/utils/a.js': "require('../services/old');\n" });
    write('server/utils/a.js', "require('../services/old');\nconst f = () => require('../services/new');\n"); commit();
    expect(inversions()).toEqual([{ rule: 'no-low-to-service', file: 'server/utils/a.js', line: 2, kind: 'lazy', target: 'server/services/new' }]);
  });

  test('renaming the importer or the imported file is not a new import', () => {
    const filler = Array.from({ length: 20 }, (_, i) => `exports.v${i} = ${i};`).join('\n');
    base({ 'server/utils/a.js': `require('../services/old');\n${filler}\n`, 'server/services/old.js': `${filler}\nexports.old = true;\n` });
    git('mv', 'server/utils/a.js', 'server/utils/b.js'); git('mv', 'server/services/old.js', 'server/services/renamed.js');
    write('server/utils/b.js', `require('../services/renamed');\n${filler}\n`); commit();
    expect(inversions()).toEqual([]);
  });

  test('a second copy in another file is reported, as identical or as the same shape', () => {
    base({ 'server/services/a.js': body() });
    write('server/services/b.js', body({ name: 'sumUp' })); commit();
    expect(copies().warnings).toMatchObject([{ kind: 'Identical', file: 'server/services/b.js', name: 'sumUp', others: [{ file: 'server/services/a.js' }] }]);
    write('server/services/b.js', body({ row: 'item' })); commit();
    expect(copies()).toMatchObject({ skipped: false, warnings: [{ kind: 'Same shape' }], siblings: [] });
  });

  test('two new files that copy each other are reported once', () => {
    base({ 'server/index.js': '' });
    write('server/services/a.js', body()); write('server/services/b.js', body()); commit();
    expect(copies().warnings).toHaveLength(1);
  });

  test('a copy in the same file, a move and a rename are not new copies', () => {
    base({ 'server/services/a.js': body(), 'server/services/b.js': 'exports.b = 1;\n', 'server/services/c.js': body({ key: 'price' }) });
    write('server/services/a.js', 'exports.a = 1;\n'); write('server/services/b.js', body());
    git('mv', 'server/services/c.js', 'server/services/d.js');
    write('server/services/d.js', body({ key: 'price' }) + body({ name: 'again', key: 'price' })); commit();
    expect(copies()).toEqual({ skipped: false, warnings: [], siblings: [] });
  });

  test('editing one of two old copies names the other; editing both the same way says nothing', () => {
    base({ 'server/services/a.js': body(), 'server/services/b.js': `\n\n${body()}` });
    const fixed = body().replace('continue;\n    }', 'throw new Error("no amount");\n    }');
    write('server/services/a.js', fixed); commit();
    expect(copies()).toMatchObject({ warnings: [], siblings: [{ kind: 'Sibling copy', file: 'server/services/a.js', others: [{ file: 'server/services/b.js', fn: { startLine: 3 } }] }] });
    write('server/services/b.js', fixed); commit();
    expect(copies()).toEqual({ skipped: false, warnings: [], siblings: [] });
  });

  test('a number changed in every copy is not a forgotten copy, even when local names differ', () => {
    const [a, b, c] = [body(), body({ row: 'item' }), body({ row: 'line' })];
    const cents = (text) => text.replace('sum * 100) / 100', 'sum * 1000) / 1000');
    base({ 'server/services/a.js': a, 'server/services/b.js': b, 'server/services/c.js': c });
    write('server/services/a.js', cents(a)); write('server/services/b.js', cents(b)); commit();
    expect(copies().siblings.map((s) => [s.file, s.others.map((o) => o.file)])).toEqual([
      ['server/services/a.js', ['server/services/c.js']], ['server/services/b.js', ['server/services/c.js']],
    ]);
    write('server/services/c.js', cents(c)); commit();
    expect(copies()).toEqual({ skipped: false, warnings: [], siblings: [] });
  });

  test('bringing a copy in line with the other one is not a forgotten copy', () => {
    base({ 'server/services/a.js': body({ word: 'paid' }), 'server/services/b.js': body() });
    write('server/services/a.js', body()); commit();
    expect(copies().siblings).toEqual([]);
  });

  test('the cache is used when present, rebuilt when broken, and shared by worktrees', () => {
    base({ 'server/services/a.js': body() });
    write('server/services/b.js', body()); commit();
    expect(copies().warnings).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    expect(fs.readdirSync(path.join(tmp, '.git')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const sha = git('rev-parse', 'HEAD:server/services/b.js');
    fs.writeFileSync(cacheFile(), JSON.stringify({ blobs: { ...saved.blobs, [sha]: { imports: [], fns: [] } } }));
    expect(copies().warnings).toEqual([]); // the stored answer was believed, so it was read
    fs.writeFileSync(cacheFile(), '{broken');
    expect(copies().warnings).toHaveLength(1);
    const other = `${tmp}-worktree`;
    try {
      git('worktree', 'add', '-q', '--detach', other);
      expect(diffCodeSimilarity(other, 'main', 'HEAD', { env: cleanEnv() }).warnings).toHaveLength(1);
      expect(fs.existsSync(path.join(other, CACHE_FILE))).toBe(false);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });

  test('running out of time or a git error is a skip, never a failure', () => {
    base({ 'server/services/a.js': body() });
    write('server/services/b.js', body()); commit();
    expect(copies({ budgetMs: 0 })).toMatchObject({ skipped: true, reason: 'timeout', warnings: [] });
    expect(diffCodeSimilarity(tmp, 'no-such-ref', 'HEAD', { env: cleanEnv() })).toMatchObject({ skipped: true, warnings: [] });
    const res = runCodeHealth(tmp, 'no-such-ref', 'HEAD', { env: cleanEnv() });
    expect(res).toMatchObject({ messages: [], blocking: 0 });
    expect(res.notes).toHaveLength(2);
  });

  describe('through check-ai-fences', () => {
    const run = (opts) => runAiFenceChecks({ cwd: tmp, env: cleanEnv(), baseRef: 'main', headRef: 'HEAD', ...opts });
    const logFile = () => path.join(tmp, '.git', 'code-health-warnings.jsonl');
    beforeEach(() => {
      base({ 'server/services/a.js': body() });
      write('server/utils/b.js', `require('../services/a');\n${body()}`); commit();
    });

    test('new findings warn, are logged once per run, and leave the check passing', () => {
      const res = run();
      expect(res.ok).toBe(true);
      expect(res.health.messages).toEqual([expect.stringMatching(/^no-low-to-service \(load-time\): server\/utils\/b\.js:1/), expect.stringContaining(ADVICE)]);
      expect(fs.readFileSync(logFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l))).toEqual([{
        ts: expect.any(String), sha: git('rev-parse', 'HEAD'), branch: 'feat/x', newLayerInversions: 1, newIdentical: 1, newSameShape: 0, siblingAlerts: 0, sample: res.health.messages[0],
      }]);
    });

    test('the command exits 0 with warnings, and 1 only with CODE_HEALTH_BLOCK=1', () => {
      const cli = (extra) => spawnSync(process.execPath, [path.resolve(__dirname, '../../scripts/check-ai-fences.js'), '--base', 'main'], { cwd: tmp, encoding: 'utf8', env: { ...cleanEnv(), ...extra } });
      const warned = cli({});
      expect(warned.status).toBe(0);
      expect(warned.stdout).toContain('WARNING (does not stop the push) no-low-to-service');
      expect(cli({ CODE_HEALTH_BLOCK: '1' }).status).toBe(1);
    });

    test('CI and skipSimilarity check layers only', () => {
      expect(run({ skipSimilarity: true }).health.messages).toHaveLength(1);
      process.env.CI = 'true';
      expect(run().health.messages).toHaveLength(1);
      expect(fs.existsSync(cacheFile())).toBe(false);
    });

    test('the audits list the same copy and import', () => {
      const saved = Object.fromEntries(Object.keys(process.env).filter((k) => k.startsWith('GIT_')).map((k) => [k, process.env[k]]));
      Object.keys(saved).forEach((k) => delete process.env[k]);
      try {
        expect(findDuplicates(tmp)).toMatchObject([{ kind: 'Identical', files: 2, repeatedLines: 12 }]);
        expect(auditLayers(tmp)).toMatchObject({ files: 2, rules: { 'no-low-to-service': { loadTime: 1, lazy: 0 } }, cycles: [] });
      } finally { Object.assign(process.env, saved); }
    });
  });
});
