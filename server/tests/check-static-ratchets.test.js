'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { runStaticRatchets } = require('../../scripts/check-static-ratchets');

const REPO_ROOT = path.resolve(__dirname, '../..');
const CLEAN_GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: CLEAN_GIT_ENV }).trim();
}

function writeRel(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function makeFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-static-ratchets-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  git(dir, ['config', 'user.email', 'test@waves.invalid']);
  git(dir, ['config', 'user.name', 'Test']);

  writeRel(dir, 'scripts/compat-shim-baseline.json', JSON.stringify({ counts: {} }, null, 2));
  writeRel(dir, 'server/tests/fixtures/admin-alert-raw-callsites.json', JSON.stringify({}, null, 2));
  writeRel(dir, 'server/services/clean.js', 'module.exports = { ok: true };\n');

  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']);
  return { dir, baseSha };
}

describe('scripts/check-static-ratchets.js', () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
  });

  test('passes on clean committed changes and ignores unstaged dirty violations', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(dir, 'server/services/clean.js', 'module.exports = { ok: 1 };\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'clean edit']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    writeRel(dir, 'server/services/clean.js', 'notifyAdmin("dirty-only");\n');

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(true);
    expect(res.failures).toEqual([]);
  });

  test('catches compat-shim (including migrations) and raw notifyAdmin regressions in committed files', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(
      dir,
      'server/services/bad-both.js',
      [
        "const svc = require('./billing');",
        "const x = typeof svc.run === 'function' ? svc.run() : null;",
        'notifyAdmin("raw");',
      ].join('\n'),
    );
    writeRel(
      dir,
      'server/models/migrations/20261214_bad_shim.js',
      "const h = require('./helper');\nconst fn = typeof h.run === 'function' ? h.run() : null;\n",
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'regress both']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('[internal-compat-shim] server/services/bad-both.js');
    expect(joined).toContain('[internal-compat-shim] server/models/migrations/20261214_bad_shim.js');
    expect(joined).toContain('[admin-alert-raw-callsite] services/bad-both.js');
  });

  test('fails closed when a required baseline JSON is deleted or malformed', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    fs.unlinkSync(path.join(dir, 'scripts/compat-shim-baseline.json'));
    writeRel(dir, 'server/tests/fixtures/admin-alert-raw-callsites.json', '{not-json');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'corrupt baselines']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('[internal-compat-shim] missing or invalid baseline scripts/compat-shim-baseline.json');
    expect(joined).toContain('[admin-alert-raw-callsite] missing or invalid baseline server/tests/fixtures/admin-alert-raw-callsites.json');
  });

  test('handles filenames containing newlines without desynchronizing batch blob reads', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(dir, 'server/services/odd\nname.js', 'notifyAdmin("in-newline-file");\n');
    writeRel(dir, 'server/services/z-after-newline.js', 'notifyAdmin("must-be-caught");\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'newline filename']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('[admin-alert-raw-callsite] services/odd\nname.js');
    expect(joined).toContain('[admin-alert-raw-callsite] services/z-after-newline.js');
  });

  test('triggers full scan on rule source changes and checks matcher parity with CRLF normalization', () => {
    const { dir } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(dir, 'server/services/preexisting-bad.js', 'notifyAdmin("preexisting");\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'add preexisting violation']);
    const base2 = git(dir, ['rev-parse', 'HEAD']);

    writeRel(dir, 'server/tests/admin-alert-raw-callsite-ratchet.test.js', '// rule tweak\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'touch authoritative ratchet suite']);
    const ruleEditHead = git(dir, ['rev-parse', 'HEAD']);
    const ruleRes = runStaticRatchets({ cwd: dir, base: base2, head: ruleEditHead });
    expect(ruleRes.ok).toBe(false);
    expect(ruleRes.failures.join('\n')).toContain('[admin-alert-raw-callsite] services/preexisting-bad.js');

    // CRLF copy of exact loaded matcher passes parity check
    const realMatcher = fs.readFileSync(path.join(REPO_ROOT, 'scripts/lib/admin-alert-scan.js'), 'utf8');
    writeRel(dir, 'scripts/lib/admin-alert-scan.js', realMatcher.replace(/\n/g, '\r\n'));
    writeRel(dir, 'server/services/preexisting-bad.js', 'module.exports = { clean: true };\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'crlf matcher copy']);
    const crlfHead = git(dir, ['rev-parse', 'HEAD']);
    expect(runStaticRatchets({ cwd: dir, base: base2, head: crlfHead })).toEqual({ ok: true, skipped: false, failures: [] });

    // Diverged matcher blob fails closed
    writeRel(dir, 'scripts/lib/admin-alert-scan.js', '// diverged matcher blob\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'diverge matcher file']);
    const divergedHead = git(dir, ['rev-parse', 'HEAD']);
    const divergedRes = runStaticRatchets({ cwd: dir, base: base2, head: divergedHead });
    expect(divergedRes.ok).toBe(false);
    expect(divergedRes.failures.join('\n')).toContain('loaded scripts/lib/admin-alert-scan.js differs from committed');
  });

  test('compares a staff screen with main: a planted break fails, the fix passes, an old one may stay', () => {
    const { dir } = makeFixtureRepo();
    dirs.push(dir);
    const screen = 'client/src/pages/admin/TaxPage.jsx';
    const commit = (rel, source) => {
      writeRel(dir, rel, source);
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'edit']);
      return git(dir, ['rev-parse', 'HEAD']);
    };
    const main = commit(screen, 'export default () => <p>Saved — reload</p>;\n');
    const check = (head) => runStaticRatchets({ cwd: dir, base: main, head });

    const broken = check(commit(screen, 'export default () => <p>Saved — reload<Button variant="danger" /></p>;\n'));
    expect(broken.ok).toBe(false);
    expect(broken.failures).toEqual([expect.stringContaining(`[admin-ui] ${screen}`)]);
    expect(broken.failures[0]).toContain('1 now, 0 on main (lines 1)');

    expect(check(commit(screen, 'export default () => <p>Saved — reload<Button variant="ghost" /></p>;\n')).failures).toEqual([]);

    git(dir, ['mv', screen, 'client/src/pages/admin/TaxesPage.jsx']);
    git(dir, ['commit', '-m', 'rename']);
    expect(check(git(dir, ['rev-parse', 'HEAD'])).failures).toEqual([]);

    const unreadable = check(commit('client/src/pages/admin/Bad.jsx', 'export default () => <p>;\n'));
    expect(unreadable.failures).toEqual([expect.stringContaining('could not check the staff screens')]);
  });

  test('fails closed with nonzero exit and diagnostic when git merge-base cannot be established', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    const badHead = 'nonexistent-ref-000000000000000000000000';
    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: badHead });
    expect(res.ok).toBe(false);
    expect(res.failures.join('\n')).toContain('cannot establish git merge-base');

    const cli = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/check-static-ratchets.js'), '--cwd', dir, '--base', baseSha, '--head', badHead],
      { encoding: 'utf8', env: CLEAN_GIT_ENV },
    );
    expect(cli.status).toBe(1);
    expect(cli.stderr).toContain('cannot establish git merge-base');
  });
});
