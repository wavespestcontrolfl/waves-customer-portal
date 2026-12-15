'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { runStaticRatchets, extractExportedFunctions } = require('../../scripts/check-static-ratchets');

const REPO_ROOT = path.resolve(__dirname, '../..');
const CLEAN_GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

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
  git(dir, ['config', 'user.email', 'test@waves.invalid']);
  git(dir, ['config', 'user.name', 'Test']);

  writeRel(dir, 'scripts/compat-shim-baseline.json', JSON.stringify({ counts: {} }, null, 2));
  writeRel(dir, 'server/tests/fixtures/admin-alert-raw-callsites.json', JSON.stringify({}, null, 2));
  writeRel(
    dir,
    'server/tests/fixtures/date-arithmetic-homes.json',
    JSON.stringify({ 'calendar-day-mutation': { 'services/legacy-date.js': 1 } }, null, 2),
  );
  writeRel(
    dir,
    'server/utils/datetime-et.js',
    'module.exports = { addETDays: () => "", etDateString: () => "", formatETDate: () => "", etCalendarDaysUntil: () => 0, validCalendarDate: () => "" };\n',
  );
  writeRel(dir, 'server/utils/staff-time-work-date.js', 'module.exports = { addStaffWorkDays: () => "", staffWorkDate: () => "" };\n');
  writeRel(dir, 'server/utils/date-only.js', 'module.exports = { dateOnlyString: () => "", validDateOnly: () => true };\n');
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

  test('catches all 3 shared static ratchet regressions in committed files', () => {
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
      ].join('\n'),
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'regress all three']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('[internal-compat-shim]');
    expect(joined).toContain('[admin-alert-raw-callsite]');
    expect(joined).toContain('[date-arithmetic-home:add-days-function]');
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

  test('catches compat shims inside migrations and parses committed date helper exports statically without executing code', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(
      dir,
      'server/models/migrations/20261214_bad_shim.js',
      "const h = require('./helper');\nconst fn = typeof h.run === 'function' ? h.run() : null;\n",
    );
    writeRel(dir, 'server/services/day-sink-check.js', 'const x = customDateHelper(new Date(Date.now() + 86400000));\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'add migration shim and day sink caller']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    writeRel(
      dir,
      'server/utils/datetime-et.js',
      [
        'throw new Error("MUST NEVER EXECUTE");',
        'function customDateHelper(d) { return String(d); }',
        'module.exports = { addETDays: () => "", etDateString: () => "", formatETDate: () => "", etCalendarDaysUntil: () => 0, validCalendarDate: () => "", customDateHelper };',
      ].join('\n'),
    );

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('[internal-compat-shim] server/models/migrations/20261214_bad_shim.js');
    expect(joined).not.toContain('day-sink-check.js');

    git(dir, ['add', 'server/utils/datetime-et.js']);
    git(dir, ['commit', '-m', 'export customDateHelper statically']);
    const head2 = git(dir, ['rev-parse', 'HEAD']);
    const res2 = runStaticRatchets({ cwd: dir, base: baseSha, head: head2 });
    expect(res2.ok).toBe(false);
    expect(res2.failures.join('\n')).toContain('[date-arithmetic-home:day-ms-math] services/day-sink-check.js');
  });

  test('fails closed when a required baseline JSON is deleted or date baseline has nonexistent paths or invalid caps', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    fs.unlinkSync(path.join(dir, 'scripts/compat-shim-baseline.json'));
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
    git(dir, ['commit', '-m', 'corrupt baselines']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('[internal-compat-shim] missing or invalid baseline scripts/compat-shim-baseline.json');
    expect(joined).toContain('[date-arithmetic-home:calendar-day-mutation] services/legacy-date.js: stale or invalid baseline entry');
    expect(joined).toContain('[date-arithmetic-home:calendar-day-mutation] services/does-not-exist.js: stale or invalid baseline entry');
  });

  test('allows JSON requires and require.main === module, while rejecting dropped required date exports and dynamic date bindings', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(dir, 'server/utils/holidays.json', '{"newYears":"01-01"}\n');
    writeRel(dir, 'server/utils/helper-fn.js', 'module.exports = () => "helper";\n');
    writeRel(
      dir,
      'server/utils/datetime-et.js',
      [
        "const h1 = require('./holidays.json');",
        "const helperFn = require('./helper-fn');",
        'if (require.main === module) { console.log(h1, helperFn()); }',
        'module.exports = { h1, addETDays: () => "", etDateString: () => "", formatETDate: () => "", etCalendarDaysUntil: () => 0, validCalendarDate: () => "" };',
      ].join('\n'),
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'date helper imports json config and main check']);
    const okHead = git(dir, ['rev-parse', 'HEAD']);
    expect(runStaticRatchets({ cwd: dir, base: baseSha, head: okHead })).toEqual({ ok: true, skipped: false, failures: [] });

    // Dropping formatETDate / staffWorkDate and adding dynamic Intl date helper must all fail closed
    writeRel(
      dir,
      'server/utils/datetime-et.js',
      [
        'const customDate = Intl.DateTimeFormat().format;',
        'module.exports = { addETDays: () => "", etDateString: () => "", etCalendarDaysUntil: () => 0, validCalendarDate: () => "", customDate };',
      ].join('\n'),
    );
    writeRel(dir, 'server/utils/staff-time-work-date.js', 'module.exports = { addStaffWorkDays: () => "" };\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'drop required exports and export dynamic date helper']);
    const badHead = git(dir, ['rev-parse', 'HEAD']);
    const badRes = runStaticRatchets({ cwd: dir, base: okHead, head: badHead });
    expect(badRes.ok).toBe(false);
    const joined = badRes.failures.join('\n');
    expect(joined).toContain('[date-arithmetic-home] server/utils/datetime-et.js: missing required export formatETDate');
    expect(joined).toContain('[date-arithmetic-home] server/utils/staff-time-work-date.js: missing required export staffWorkDate');
    expect(joined).toContain('cannot statically verify dynamic or non-constant date/day export "customDate"');
  });

  test('handles filenames containing newlines without desynchronizing batch blob reads and drops overwritten duplicate date helper exports', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(dir, 'server/services/odd\nname.js', 'module.exports = { ok: true };\n');
    writeRel(dir, 'server/services/z-after-newline.js', 'notifyAdmin("must-be-caught");\n');
    writeRel(
      dir,
      'server/utils/datetime-et.js',
      [
        'let formatETDate = () => "";',
        'formatETDate = null;',
        'module.exports = { addETDays: () => "", etDateString: () => "", etDateString: "not-a-function", formatETDate, etCalendarDaysUntil: () => 0, validCalendarDate: () => "" };',
      ].join('\n'),
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'newline filename and overwritten date exports']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('[admin-alert-raw-callsite] services/z-after-newline.js');
    expect(joined).toContain('[date-arithmetic-home] server/utils/datetime-et.js: missing required export etDateString');
    expect(joined).toContain('[date-arithmetic-home] server/utils/datetime-et.js: missing required export formatETDate');
  });

  test('triggers full repo scan when ratchet rule sources change, and rejects delete/aliased/inline-reexport mutations in date helpers', () => {
    const { dir, baseSha } = makeFixtureRepo();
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

    writeRel(
      dir,
      'server/utils/datetime-et.js',
      [
        'module.exports = { addETDays() {}, etDateString() {}, formatETDate() {}, etCalendarDaysUntil() {}, validCalendarDate() {} };',
        'delete module.exports.addETDays;',
      ].join('\n'),
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'delete exported addETDays']);
    const delHead = git(dir, ['rev-parse', 'HEAD']);
    const delRes = runStaticRatchets({ cwd: dir, base: baseSha, head: delHead });
    expect(delRes.ok).toBe(false);
    expect(delRes.failures.join('\n')).toContain('unsupported dynamic export using "module"');

    writeRel(
      dir,
      'server/utils/datetime-et.js',
      [
        'const api = { addETDays() {}, etDateString() {}, formatETDate() {}, etCalendarDaysUntil() {}, validCalendarDate() {} };',
        'const alias = api;',
        'module.exports = api;',
        'delete alias.addETDays;',
      ].join('\n'),
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'mutate aliased export object']);
    const aliasHead = git(dir, ['rev-parse', 'HEAD']);
    const aliasRes = runStaticRatchets({ cwd: dir, base: baseSha, head: aliasHead });
    expect(aliasRes.ok).toBe(false);
    expect(aliasRes.failures.join('\n')).toContain('unsupported export form');

    writeRel(
      dir,
      'server/utils/datetime-et.js',
      "module.exports = { addETDays() {}, etDateString() {}, formatETDate() {}, etCalendarDaysUntil() {}, validCalendarDate() {}, customDate: require('./calendar').customDate };\n",
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'direct re-export of customDate']);
    const reexportHead = git(dir, ['rev-parse', 'HEAD']);
    const reexportRes = runStaticRatchets({ cwd: dir, base: baseSha, head: reexportHead });
    expect(reexportRes.ok).toBe(false);
    expect(reexportRes.failures.join('\n')).toContain('cannot statically verify dynamic or non-constant date/day export "customDate"');

    // Getter/setter accessors on module.exports must be rejected (not treated as callable functions)
    writeRel(
      dir,
      'server/utils/datetime-et.js',
      'module.exports = { get addETDays() { return null; }, etDateString() {}, formatETDate() {}, etCalendarDaysUntil() {}, validCalendarDate() {} };\n',
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'getter accessor on addETDays']);
    const getterHead = git(dir, ['rev-parse', 'HEAD']);
    const getterRes = runStaticRatchets({ cwd: dir, base: baseSha, head: getterHead });
    expect(getterRes.ok).toBe(false);
    expect(getterRes.failures.join('\n')).toContain('unsupported accessor "addETDays"');

    // Committed matcher differing from loaded disk matcher must fail closed
    writeRel(dir, 'scripts/lib/static-ratchet-matchers.js', '// diverged matcher blob\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'diverge matcher file']);
    const divergedHead = git(dir, ['rev-parse', 'HEAD']);
    const divergedRes = runStaticRatchets({ cwd: dir, base: baseSha, head: divergedHead });
    expect(divergedRes.ok).toBe(false);
    expect(divergedRes.failures.join('\n')).toContain('loaded scripts/lib/static-ratchet-matchers.js differs from committed');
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

  test('static AST date-sink extraction matches runtime exports on the real Waves date helper modules', () => {
    const homes = [
      'server/utils/datetime-et.js',
      'server/utils/staff-time-work-date.js',
      'server/utils/date-only.js',
    ];
    const blobs = new Map(homes.map((rel) => [rel, fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')]));
    const ctx = { blobs, cache: new Map(), errors: [] };

    for (const rel of homes) {
      const runtimeMod = require(path.join(REPO_ROOT, rel));
      const expected = Object.keys(runtimeMod)
        .filter((name) => typeof runtimeMod[name] === 'function' && /date|day/i.test(name))
        .sort();
      const astFns = [...extractExportedFunctions(ctx, rel)]
        .filter((name) => /date|day/i.test(name))
        .sort();
      expect(astFns).toEqual(expected);
    }
    expect(ctx.errors).toEqual([]);
  });
});
