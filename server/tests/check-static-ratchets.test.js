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
  writeRel(
    dir,
    'server/tests/fixtures/date-arithmetic-homes.json',
    JSON.stringify({ 'calendar-day-mutation': { 'services/legacy-date.js': 1 } }, null, 2),
  );
  writeRel(dir, 'server/utils/datetime-et.js', 'module.exports = { etDateString: () => "" };\n');
  writeRel(dir, 'server/utils/staff-time-work-date.js', 'module.exports = { addStaffWorkDays: () => "" };\n');
  writeRel(dir, 'server/utils/date-only.js', 'module.exports = { dateOnlyString: () => "" };\n');
  writeRel(dir, 'server/services/legacy-date.js', 'function f(d) { d.setDate(d.getDate() + 1); }\n');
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

  test('catches all 3 shared static ratchet regressions in committed files (including migrations and day-ms-math sinks)', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(
      dir,
      'server/services/bad-all.js',
      [
        "const svc = require('./billing');",
        "const x = typeof svc.run === 'function' ? svc.run() : null;",
        'notifyAdmin("raw");',
        'function addDays(d, n) { return d; }',
        'const tomorrow = formatETDate(new Date(Date.now() + 86400000));',
      ].join('\n'),
    );
    writeRel(
      dir,
      'server/models/migrations/20261214_bad_shim.js',
      "const h = require('./helper');\nconst fn = typeof h.run === 'function' ? h.run() : null;\n",
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'regress all three']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('[internal-compat-shim] server/services/bad-all.js');
    expect(joined).toContain('[internal-compat-shim] server/models/migrations/20261214_bad_shim.js');
    expect(joined).toContain('[admin-alert-raw-callsite] services/bad-all.js');
    expect(joined).toContain('[date-arithmetic-home:add-days-function] services/bad-all.js');
    expect(joined).toContain('[date-arithmetic-home:day-ms-math] services/bad-all.js');
  });

  test('flags stale date-arithmetic baseline entries when a file drops to 0 or is deleted', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(dir, 'server/services/legacy-date.js', 'function f() { return 1; }\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'clean legacy date']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    expect(res.failures.join('\n')).toContain('count dropped to 0');

    fs.unlinkSync(path.join(dir, 'server/services/legacy-date.js'));
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'delete legacy date']);
    const delHead = git(dir, ['rev-parse', 'HEAD']);
    const delRes = runStaticRatchets({ cwd: dir, base: baseSha, head: delHead });
    expect(delRes.ok).toBe(false);
    expect(delRes.failures.join('\n')).toContain('deleted file still listed');
  });

  test('fails closed when a required baseline JSON or date home is deleted, or date baseline has nonexistent paths or invalid caps', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    fs.unlinkSync(path.join(dir, 'scripts/compat-shim-baseline.json'));
    fs.unlinkSync(path.join(dir, 'server/utils/date-only.js'));
    writeRel(
      dir,
      'server/tests/fixtures/date-arithmetic-homes.json',
      JSON.stringify({
        'calendar-day-mutation': {
          'services/legacy-date.js': 0,
          'services/does-not-exist.js': 2,
        },
      }, null, 2),
    );
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'corrupt baselines and remove home']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('[internal-compat-shim] missing or invalid baseline scripts/compat-shim-baseline.json');
    expect(joined).toContain('[date-arithmetic-home] missing home file server/utils/date-only.js');
    expect(joined).toContain('[date-arithmetic-home:calendar-day-mutation] services/legacy-date.js: stale or invalid baseline entry');
    expect(joined).toContain('[date-arithmetic-home:calendar-day-mutation] services/does-not-exist.js: stale or invalid baseline entry');
  });

  test('handles filenames containing newlines without desynchronizing batch blob reads', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(dir, 'server/services/odd\nname.js', 'module.exports = { ok: true };\n');
    writeRel(dir, 'server/services/z-after-newline.js', 'notifyAdmin("must-be-caught");\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'newline filename']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    expect(res.failures.join('\n')).toContain('[admin-alert-raw-callsite] services/z-after-newline.js');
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

    // CRLF copy of exact loaded matcher + real date helpers passes parity & export sync checks
    for (const rel of ['server/utils/datetime-et.js', 'server/utils/staff-time-work-date.js', 'server/utils/date-only.js']) {
      writeRel(dir, rel, fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    }
    const realMatcher = fs.readFileSync(path.join(REPO_ROOT, 'scripts/lib/static-ratchet-matchers.js'), 'utf8');
    writeRel(dir, 'scripts/lib/static-ratchet-matchers.js', realMatcher.replace(/\n/g, '\r\n'));
    writeRel(dir, 'server/services/preexisting-bad.js', 'module.exports = { clean: true };\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'crlf matcher copy']);
    const crlfHead = git(dir, ['rev-parse', 'HEAD']);
    expect(runStaticRatchets({ cwd: dir, base: base2, head: crlfHead })).toEqual({ ok: true, skipped: false, failures: [] });

    // Editing matcher alone when a committed helper lacks required exports must trigger export verification
    const badDateOnly = fs.readFileSync(path.join(REPO_ROOT, 'server/utils/date-only.js'), 'utf8').replace('  dateOnlyString,\n', '');
    writeRel(dir, 'server/utils/date-only.js', badDateOnly);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'drop dateOnlyString from date-only.js']);
    const missingFromDateOnlyHead = git(dir, ['rev-parse', 'HEAD']);
    const perModRes = runStaticRatchets({ cwd: dir, base: crlfHead, head: missingFromDateOnlyHead });
    expect(perModRes.ok).toBe(false);
    expect(perModRes.failures.join('\n')).toContain('[date-arithmetic-home] server/utils/date-only.js: missing required export dateOnlyString');

    // Touching static-ratchet-matchers.js alone against that broken tree also catches the drift
    writeRel(dir, 'scripts/lib/static-ratchet-matchers.js', realMatcher);
    git(dir, ['add', 'scripts/lib/static-ratchet-matchers.js']);
    git(dir, ['commit', '-m', 'touch matcher with LF endings']);
    const matcherTouchHead = git(dir, ['rev-parse', 'HEAD']);
    const matcherSyncRes = runStaticRatchets({ cwd: dir, base: missingFromDateOnlyHead, head: matcherTouchHead });
    expect(matcherSyncRes.ok).toBe(false);
    expect(matcherSyncRes.failures.join('\n')).toContain('[date-arithmetic-home] server/utils/date-only.js: missing required export dateOnlyString');

    // Diverged matcher blob fails closed
    writeRel(dir, 'scripts/lib/static-ratchet-matchers.js', '// diverged matcher blob\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'diverge matcher file']);
    const divergedHead = git(dir, ['rev-parse', 'HEAD']);
    const divergedRes = runStaticRatchets({ cwd: dir, base: base2, head: divergedHead });
    expect(divergedRes.ok).toBe(false);
    expect(divergedRes.failures.join('\n')).toContain('loaded scripts/lib/static-ratchet-matchers.js differs from committed');
  });

  test('validates committed date helper exports when a date home changes (new sink, destructured overwrite, shadowing parameter)', () => {
    const { dir } = makeFixtureRepo();
    dirs.push(dir);
    // Copy the real Waves date helper modules into the fixture repo so DATE_SINK_NAMES matches cleanly
    for (const rel of ['server/utils/datetime-et.js', 'server/utils/staff-time-work-date.js', 'server/utils/date-only.js']) {
      writeRel(dir, rel, fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    }
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'seed real date helpers']);
    const realBase = git(dir, ['rev-parse', 'HEAD']);

    // Shadowing parameter mutation inside a function body must NOT invalidate top-level helper
    const realDatetime = fs.readFileSync(path.join(REPO_ROOT, 'server/utils/datetime-et.js'), 'utf8');
    writeRel(dir, 'server/utils/datetime-et.js', `${realDatetime}\nfunction localShadow(formatETDate) { formatETDate = null; return formatETDate; }\n`);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'shadowing parameter edit']);
    const shadowHead = git(dir, ['rev-parse', 'HEAD']);
    expect(runStaticRatchets({ cwd: dir, base: realBase, head: shadowHead })).toEqual({ ok: true, skipped: false, failures: [] });

    // Adding a new exported formatLocalDay helper + day-ms-math caller must fail both sync check and day-ms-math
    const withNewHelper = realDatetime.replace(
      'module.exports = {',
      'function formatLocalDay(d) { return String(d); }\nmodule.exports = {\n  formatLocalDay,',
    );
    writeRel(dir, 'server/utils/datetime-et.js', withNewHelper);
    writeRel(dir, 'server/services/new-sink-caller.js', 'const x = formatLocalDay(new Date(Date.now() + 86400000));\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'add formatLocalDay and caller']);
    const newSinkHead = git(dir, ['rev-parse', 'HEAD']);
    const newSinkRes = runStaticRatchets({ cwd: dir, base: realBase, head: newSinkHead });
    expect(newSinkRes.ok).toBe(false);
    expect(newSinkRes.failures.join('\n')).toContain('unexpected date helper export "formatLocalDay"');
    expect(newSinkRes.failures.join('\n')).toContain('[date-arithmetic-home:day-ms-math] services/new-sink-caller.js');

    // Top-level destructured overwrite (`[formatETDate] = [null]`) must invalidate formatETDate
    writeRel(dir, 'server/utils/datetime-et.js', `${realDatetime}\n[formatETDate] = [null];\n`);
    writeRel(dir, 'server/services/new-sink-caller.js', 'module.exports = { clean: true };\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'destructured overwrite of formatETDate']);
    const destrHead = git(dir, ['rev-parse', 'HEAD']);
    const destrRes = runStaticRatchets({ cwd: dir, base: realBase, head: destrHead });
    expect(destrRes.ok).toBe(false);
    expect(destrRes.failures.join('\n')).toContain('[date-arithmetic-home] server/utils/datetime-et.js: missing required export formatETDate');

    // Non-function export drift (adding HOURS_PER_WEEK or dropping TZ) must fail parity with DATE_NON_FN_EXPORTS
    const badNonFns = realDatetime.replace('  TZ, ', '  HOURS_PER_WEEK: 168, ');
    writeRel(dir, 'server/utils/datetime-et.js', badNonFns);
    git(dir, ['add', 'server/utils/datetime-et.js']);
    git(dir, ['commit', '-m', 'drift non-function exports']);
    const nonFnHead = git(dir, ['rev-parse', 'HEAD']);
    const nonFnRes = runStaticRatchets({ cwd: dir, base: realBase, head: nonFnHead });
    expect(nonFnRes.ok).toBe(false);
    expect(nonFnRes.failures.join('\n')).toContain('unexpected non-function export "HOURS_PER_WEEK"');
    expect(nonFnRes.failures.join('\n')).toContain('missing non-function export "TZ"');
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
