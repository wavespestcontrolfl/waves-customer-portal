'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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
  writeRel(dir, 'server/tests/fixtures/billing-rule-homes.json', JSON.stringify({}, null, 2));
  writeRel(
    dir,
    'server/tests/fixtures/date-arithmetic-homes.json',
    JSON.stringify({ 'calendar-day-mutation': { 'services/legacy-date.js': 1 } }, null, 2),
  );
  writeRel(
    dir,
    'server/tests/fixtures/credit-applied-not-owed-sites.json',
    JSON.stringify({ 'server/services/legacy-credit.js': { max: 1, reason: 'legacy non-owed total display baseline' } }, null, 2),
  );
  writeRel(
    dir,
    'server/utils/datetime-et.js',
    'module.exports = { addETDays: () => "", etDateString: () => "", formatETDate: () => "", etCalendarDaysUntil: () => 0, validCalendarDate: () => "" };\n',
  );
  writeRel(dir, 'server/utils/staff-time-work-date.js', 'module.exports = { addStaffWorkDays: () => "", staffWorkDate: () => "" };\n');
  writeRel(dir, 'server/utils/date-only.js', 'module.exports = { dateOnlyString: () => "", validDateOnly: () => true };\n');
  for (const rel of [
    'server/services/billing-lane.js',
    'server/services/estimate-converter.js',
    'server/services/estimate-first-application-invoice.js',
    'server/services/first-application-sibling-split.js',
    'server/services/visit-completion-packets.js',
    'server/services/visit-linked-invoice-withdrawal.js',
    'server/services/payer.js',
    'server/services/stripe-pricing.js',
  ]) {
    writeRel(dir, rel, 'module.exports = {};\n');
  }
  for (const rel of [
    'server/services/invoice-helpers.js',
    'server/services/open-balance.js',
    'server/routes/billing-v2.js',
    'server/routes/admin-customers.js',
    'server/services/intelligence-bar/dashboard-tools.js',
    'server/services/intelligence-bar/tax-tools.js',
  ]) {
    writeRel(dir, rel, 'const cols = ["total", "credit_applied", "amount_paid"];\n');
  }
  writeRel(dir, 'server/services/legacy-date.js', 'function f(d) { d.setDate(d.getDate() + 1); }\n');
  writeRel(dir, 'server/services/legacy-credit.js', 'const q = "SELECT total, credit_applied FROM invoices";\n');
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

  test('catches all 5 static ratchet regressions in committed files', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(
      dir,
      'server/services/bad-all.js',
      [
        "const svc = require('./billing');",
        "const x = typeof svc.run === 'function' ? svc.run() : null;",
        'notifyAdmin("raw");',
        'const row = rowObj.first_application_invoice_id;',
        'function addDays(d, n) { return d; }',
        "const sql = 'SELECT total - credit_applied FROM invoices';",
      ].join('\n'),
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'regress all five']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('[internal-compat-shim]');
    expect(joined).toContain('[admin-alert-raw-callsite]');
    expect(joined).toContain('[billing-rule-home:combined-invoice-coverage]');
    expect(joined).toContain('[date-arithmetic-home:add-days-function]');
    expect(joined).toContain('[invoice-amount-owed]');
  });

  test('flags stale date-arithmetic baseline entries when a file drops to 0 or is deleted, and missing invoice allowlist files', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(dir, 'server/services/legacy-date.js', 'function f() { return 1; }\n');
    fs.unlinkSync(path.join(dir, 'server/services/legacy-credit.js'));
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'clean date and delete credit']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);

    const res = runStaticRatchets({ cwd: dir, base: baseSha, head: headSha });
    expect(res.ok).toBe(false);
    const joined = res.failures.join('\n');
    expect(joined).toContain('count dropped to 0');
    expect(joined).toContain('missing file still listed');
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

    // Uncommitted export in working tree must NOT affect committed-blob discovery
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

    // Committing datetime-et.js with top-level throw proves zero code execution while picking up customDateHelper via AST
    git(dir, ['add', 'server/utils/datetime-et.js']);
    git(dir, ['commit', '-m', 'export customDateHelper statically']);
    const head2 = git(dir, ['rev-parse', 'HEAD']);
    const res2 = runStaticRatchets({ cwd: dir, base: baseSha, head: head2 });
    expect(res2.ok).toBe(false);
    expect(res2.failures.join('\n')).toContain('[date-arithmetic-home:day-ms-math] services/day-sink-check.js');
  });

  test('fails closed when a required baseline JSON is deleted, or when date/invoice baselines have nonexistent paths or invalid entries', () => {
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
    writeRel(
      dir,
      'server/tests/fixtures/credit-applied-not-owed-sites.json',
      JSON.stringify({
        'server/services/legacy-credit.js': { max: 0, reason: 'too short' },
        'server/services/ghost.js': { max: 1, reason: 'valid length reason for missing ghost file' },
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
    expect(joined).toContain('[invoice-amount-owed] server/services/legacy-credit.js: allowlist entry in server/tests/fixtures/credit-applied-not-owed-sites.json must include a reason longer than 20 chars');
    expect(joined).toContain('[invoice-amount-owed] server/services/legacy-credit.js: allowlist entry in server/tests/fixtures/credit-applied-not-owed-sites.json must have a positive integer max');
    expect(joined).toContain('[invoice-amount-owed] server/services/ghost.js: missing file still listed');
  });

  test('catches deleted billing homes, protected invoice readers losing amount_paid, and allows JSON requires in date helpers', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(dir, 'server/utils/holidays.json', '{"newYears":"01-01"}\n');
    writeRel(
      dir,
      'server/utils/datetime-et.js',
      [
        "const h1 = require('./holidays.json');",
        "const h2 = require('./holidays');",
        'module.exports = { h1, h2, addETDays: () => "", etDateString: () => "", formatETDate: () => "", etCalendarDaysUntil: () => 0, validCalendarDate: () => "" };',
      ].join('\n'),
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'date helper imports json config']);
    const jsonHead = git(dir, ['rev-parse', 'HEAD']);
    const jsonRes = runStaticRatchets({ cwd: dir, base: baseSha, head: jsonHead });
    expect(jsonRes.ok).toBe(true);
    expect(jsonRes.failures).toEqual([]);

    fs.unlinkSync(path.join(dir, 'server/services/stripe-pricing.js'));
    writeRel(dir, 'server/routes/billing-v2.js', 'module.exports = { ok: true };\n');
    writeRel(
      dir,
      'server/utils/datetime-et.js',
      'module.exports = { addETDays: () => "", etDateString: () => "", etCalendarDaysUntil: () => 0, validCalendarDate: () => "" };\n',
    );
    writeRel(dir, 'server/utils/staff-time-work-date.js', 'module.exports = { addStaffWorkDays: () => "" };\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'delete billing home, drop amount_paid, and drop required date exports']);
    const badHead = git(dir, ['rev-parse', 'HEAD']);
    const badRes = runStaticRatchets({ cwd: dir, base: jsonHead, head: badHead });
    expect(badRes.ok).toBe(false);
    const joined = badRes.failures.join('\n');
    expect(joined).toContain('[billing-rule-home] missing home file server/services/stripe-pricing.js');
    expect(joined).toContain('[invoice-amount-owed] server/routes/billing-v2.js: required owed-amount reader must carry amount_paid');
    expect(joined).toContain('[date-arithmetic-home] server/utils/datetime-et.js: missing required export formatETDate');
    expect(joined).toContain('[date-arithmetic-home] server/utils/staff-time-work-date.js: missing required export staffWorkDate');
  });

  test('handles filenames containing newlines without desynchronizing batch blob reads and drops overwritten date helper exports', () => {
    const { dir, baseSha } = makeFixtureRepo();
    dirs.push(dir);
    writeRel(dir, 'server/services/odd\nname.js', 'module.exports = { ok: true };\n');
    writeRel(dir, 'server/services/z-after-newline.js', 'notifyAdmin("must-be-caught");\n');
    writeRel(
      dir,
      'server/utils/datetime-et.js',
      [
        'const base = { addETDays: () => "", etDateString: () => "", formatETDate: () => "", etCalendarDaysUntil: () => 0, validCalendarDate: () => "" };',
        'module.exports = { ...base, etDateString: "not-a-function" };',
        'Object.assign(module.exports, { formatETDate: null });',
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

  test('static AST date-sink extraction matches runtime exports on the real Waves date helper modules', () => {
    const homes = [
      'server/utils/datetime-et.js',
      'server/utils/staff-time-work-date.js',
      'server/utils/date-only.js',
    ];
    const blobs = new Map(homes.map((rel) => [rel, fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')]));
    const ctx = { cwd: REPO_ROOT, head: 'HEAD', blobs, cache: new Map(), visiting: new Set(), errors: [] };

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
