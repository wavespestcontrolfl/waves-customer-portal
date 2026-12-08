const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  AI_FENCE_BASELINE_REL,
  checkCronSchedulesInSource,
  checkInternalsExportInSource,
  reportAiFenceViolations,
  reportStaleAiFenceBaseline,
  checkAiFenceBaselineGrowth,
  isProdCodePath,
  parseNumstatZ,
  extractCommitTrailerOverride,
  evaluateGodFileGrowth,
} = require('../../scripts/lib/ai-fences');
const { runAiFenceChecks } = require('../../scripts/check-ai-fences');

describe('scripts/lib/ai-fences', () => {
  describe('checkCronSchedulesInSource (Rule 17)', () => {
    test('detects CommonJS, destructured, computed, inline require, and TypeScript cron.schedule calls', () => {
      expect(checkCronSchedulesInSource('server/services/a.js', `
        const cron = require('../utils/scheduled-cron');
        cron.schedule('0 8 * * *', () => {});
        cron['schedule']('0 9 * * *', () => {});
      `)).toHaveLength(2);

      expect(checkCronSchedulesInSource('server/services/b.ts', `
        import cron, { schedule } from '../utils/scheduled-cron';
        export const exportedSchedule = cron.schedule;
        const run = (n: number): void => { schedule('*/5 * * * *', () => n); exportedSchedule('0 2 * * *', () => n); };
      `)).toHaveLength(2);

      expect(checkCronSchedulesInSource('server/services/c.js', `
        const { schedule } = require('../utils/scheduled-cron');
        schedule('0 6 * * 1', () => {});
        require('../utils/scheduled-cron').schedule('0 7 * * 1', () => {});
      `)).toHaveLength(2);

      expect(checkCronSchedulesInSource('server/services/d.js', `
        const cron = require('../utils/scheduled-cron');
        const { schedule, scheduleInterval } = cron;
        const runCron = cron.schedule;
        const aliasSchedule = schedule;
        schedule('0 5 * * *', () => {});
        scheduleInterval(60000, () => {});
        runCron('0 6 * * *', () => {});
        aliasSchedule('0 7 * * *', () => {});
      `)).toHaveLength(4);
    });

    test('detects injected cron parameter schedule calls in functions, class methods, and object methods', () => {
      expect(checkCronSchedulesInSource('server/services/injected.js', `
        function scheduleRecovery(cron) {
          return cron.schedule('*/10 * * * *', () => {});
        }
        function startDestructured({ cron }) {
          return cron.schedule('0 4 * * *', () => {});
        }
        class Runner {
          boot(cron) { return cron.schedule('0 5 * * *', () => {}); }
        }
        const obj = {
          init(cron) { return cron.schedule('0 6 * * *', () => {}); },
        };
        module.exports = { scheduleRecovery, startDestructured, Runner, obj };
      `)).toHaveLength(4);
    });

    test('fails closed on parse errors even when baseline cap is >= 1', () => {
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const baseline = { cronSchedules: { 'server/services/broken.js': 1 }, internalsExports: { 'server/services/broken.js': 1 } };
        const badSrc = 'const cron = require("../utils/scheduled-cron"); cron.schedule( ; const _internals = {';
        expect(reportAiFenceViolations('server/services/broken.js', badSrc, baseline)).toBe(2);
      } finally {
        spy.mockRestore();
      }
    });

    test('ignores shadowed local parameter/variable names when schedule is imported at top level', () => {
      expect(checkCronSchedulesInSource('server/services/shadow.js', `
        const { schedule } = require('../utils/scheduled-cron');
        function helper(schedule) { return schedule('not-a-cron'); }
        const other = () => { const schedule = () => 1; return schedule(); };
        module.exports = { helper, other, ref: schedule };
      `)).toEqual([]);
    });

    test('ignores unrelated .schedule() and .scheduleInterval() calls in files without a cron receiver', () => {
      expect(checkCronSchedulesInSource('server/services/ok.js', `
        const planner = { schedule: () => true, scheduleInterval: () => true };
        planner.schedule('2026-12-07');
        planner.scheduleInterval(1000);
      `)).toEqual([]);
    });
  });

  describe('checkInternalsExportInSource (Rule 18)', () => {
    test('detects CJS, Object.assign, and ESM _internals exports including .ts files', () => {
      expect(checkInternalsExportInSource('server/services/a.js', 'module.exports = { run, _internals: { helper } };')).toHaveLength(1);
      expect(checkInternalsExportInSource('server/services/b.js', 'module.exports._internals = { helper };')).toHaveLength(1);
      expect(checkInternalsExportInSource('server/services/c.js', 'exports._internals = { helper };')).toHaveLength(1);
      expect(checkInternalsExportInSource('server/services/d.js', 'Object.assign(module.exports, { _internals: { helper } });')).toHaveLength(1);
      expect(checkInternalsExportInSource('server/services/e.ts', 'export const _internals: Record<string, unknown> = {};')).toHaveLength(1);
      expect(checkInternalsExportInSource('client/src/lib/f.ts', 'const x = 1; export { x as _internals };')).toHaveLength(1);
      expect(checkInternalsExportInSource('server/routes/r.js', 'const router = {}; router._internals = { h }; module.exports = router;')).toHaveLength(1);
      expect(checkInternalsExportInSource('server/routes/r2.js', 'const router = {}; Object.assign(router, { _internals: { h } }); module.exports = router;')).toHaveLength(1);
      expect(checkInternalsExportInSource('client/src/lib/g.ts', 'const api = {}; api._internals = { h }; export default api;')).toHaveLength(1);
      expect(checkInternalsExportInSource('server/services/h.js', 'const api = { _internals: { h } }; module.exports = api;')).toHaveLength(1);
      expect(checkInternalsExportInSource('client/src/lib/i.ts', 'export default { _internals: { h } };')).toHaveLength(1);
    });

    test('flags stale baseline caps when schedules or _internals exports are removed', () => {
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const baseline = { cronSchedules: { 'server/services/scheduler.js': 5, 'server/services/gone.js': 1 }, internalsExports: { 'server/routes/r.js': 1 } };
        const scanned = { cronSchedules: { 'server/services/scheduler.js': 4 }, internalsExports: { 'server/routes/r.js': 1 } };
        expect(reportStaleAiFenceBaseline(baseline, scanned)).toBe(2);
      } finally {
        spy.mockRestore();
      }
    });

    test('ignores local non-exported _internals variables and shadowed parameter names matching exported bindings, exports, or module', () => {
      expect(checkInternalsExportInSource('server/services/ok.js', `
        const _internals = { helper: () => 1 };
        const api = { publicApi: () => _internals.helper() };
        function mutateLocal(api, exports, module) {
          api._internals = { localOnly: true };
          exports._internals = { localOnly: true };
          module.exports = { _internals: { localOnly: true } };
        }
        module.exports = api;
      `)).toEqual([]);
    });
  });

  describe('checkAiFenceBaselineGrowth', () => {
    test('allows shrinking or unchanged caps and rejects increases, new entries, and invalid values', () => {
      const base = { cronSchedules: { 'server/services/scheduler.js': 10 }, internalsExports: { 'server/services/a.js': 1 } };
      expect(checkAiFenceBaselineGrowth(base, { cronSchedules: { 'server/services/scheduler.js': 9 }, internalsExports: {} })).toEqual([]);
      expect(checkAiFenceBaselineGrowth(base, base)).toEqual([]);

      const grew = checkAiFenceBaselineGrowth(base, {
        cronSchedules: { 'server/services/scheduler.js': 11, 'server/services/new.js': 1 },
        internalsExports: { 'server/services/a.js': -1 },
      });
      expect(grew).toHaveLength(3);
      expect(grew.map((r) => r.file).sort()).toEqual(['server/services/a.js', 'server/services/new.js', 'server/services/scheduler.js']);
    });
  });

  describe('evaluateGodFileGrowth & parseNumstatZ', () => {
    test('parses ordinary and -M renamed NUL-delimited numstat entries', () => {
      const raw = ['80\t2\tserver/routes/big.js', '10\t0\t', 'server/old.js', 'server/new.js', '-\t-\tassets/logo.png', ''].join('\0');
      expect(parseNumstatZ(raw)).toEqual([
        { added: 80, deleted: 2, oldPath: 'server/routes/big.js', newPath: 'server/routes/big.js' },
        { added: 10, deleted: 0, oldPath: 'server/old.js', newPath: 'server/new.js' },
        { added: null, deleted: null, oldPath: 'assets/logo.png', newPath: 'assets/logo.png' },
      ]);
    });

    test('blocks >75 net lines on >=1,000-line prod files, ignores tests/migrations/small files/shrinks, and honors override', () => {
      expect(isProdCodePath('server/routes/big.js')).toBe(true);
      expect(isProdCodePath('client/src/pages/Big.tsx')).toBe(true);
      expect(isProdCodePath('server/tests/big.test.js')).toBe(false);
      expect(isProdCodePath('server/models/migrations/20261206_x.js')).toBe(false);

      const entries = [
        { added: 90, deleted: 5, oldPath: 'server/routes/big.js', newPath: 'server/routes/big.js' },
        { added: 100, deleted: 40, oldPath: 'server/routes/ok-net.js', newPath: 'server/routes/ok-net.js' },
        { added: 200, deleted: 0, oldPath: 'server/routes/small.js', newPath: 'server/routes/small.js' },
        { added: 300, deleted: 0, oldPath: 'server/tests/huge.test.js', newPath: 'server/tests/huge.test.js' },
      ];
      const sizes = {
        'server/routes/big.js': 1500,
        'server/routes/ok-net.js': 1500,
        'server/routes/small.js': 400,
        'server/tests/huge.test.js': 2000,
      };
      const blocked = evaluateGodFileGrowth(entries, (p) => sizes[p] || 0);
      expect(blocked.violations).toHaveLength(1);
      expect(blocked.violations[0]).toMatchObject({ file: 'server/routes/big.js', baseLines: 1500, net: 85, maxNetGrowth: 75 });

      const accepted = evaluateGodFileGrowth(entries, (p) => sizes[p] || 0, {
        acceptedRaw: 'server/routes/big.js:indivisible hotfix',
      });
      expect(accepted.violations).toEqual([]);
      expect(accepted.acceptedHits).toHaveLength(1);
    });
  });

  describe('runAiFenceChecks end-to-end in git repo', () => {
    let tmp;
    const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    const git = (args) => execFileSync('git', args, { cwd: tmp, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const write = (rel, content) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };

    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-ai-fences-'));
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 'test@waves.local']);
      git(['config', 'user.name', 'Test']);
      write('server/routes/big.js', Array.from({ length: 1050 }, (_, i) => `const x${i} = ${i};`).join('\n') + '\n');
      write(AI_FENCE_BASELINE_REL, JSON.stringify({ cronSchedules: { 'server/services/scheduler.js': 2 }, internalsExports: {} }) + '\n');
      git(['add', '.']);
      git(['commit', '--no-verify', '-m', 'base']);
      git(['checkout', '-b', 'feat/test']);
    });

    afterEach(() => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    test('blocks god-file growth >75 lines and baseline cap increases, and allows shrinking + overrides', () => {
      const baseText = fs.readFileSync(path.join(tmp, 'server/routes/big.js'), 'utf8');
      write('server/routes/big.js', baseText + Array.from({ length: 80 }, (_, i) => `const y${i} = ${i};`).join('\n') + '\n');
      write(AI_FENCE_BASELINE_REL, JSON.stringify({ cronSchedules: { 'server/services/scheduler.js': 3 }, internalsExports: {} }) + '\n');
      git(['add', '.']);
      git(['commit', '--no-verify', '-m', 'bloat']);

      const failRes = runAiFenceChecks({ cwd: tmp, env: cleanEnv(), baseRef: 'main', headRef: 'HEAD' });
      expect(failRes.ok).toBe(false);
      expect(failRes.godViolations).toHaveLength(1);
      expect(failRes.baselineErrors).toHaveLength(1);

      // Direct-to-main mode skips god-file growth cap but still enforces shrink-only baseline against remoteSha
      const mainSha = git(['rev-parse', 'main']).trim();
      const mainRes = runAiFenceChecks({ cwd: tmp, env: cleanEnv(), baseRef: 'main', headRef: 'HEAD', remoteSha: mainSha, skipGodFile: true });
      expect(mainRes.ok).toBe(false);
      expect(mainRes.godViolations).toEqual([]);
      expect(mainRes.baselineErrors).toHaveLength(1);

      const overrideRes = runAiFenceChecks({
        cwd: tmp,
        env: cleanEnv(),
        baseRef: 'main',
        headRef: 'HEAD',
        godAcceptedRaw: 'server/routes/big.js:approved',
        baselineAccepted: true,
      });
      expect(overrideRes.ok).toBe(true);
      expect(overrideRes.godAccepted).toHaveLength(1);

      // Shrink baseline and trim growth back within cap -> clean
      write('server/routes/big.js', baseText + 'const ok = 1;\n');
      write(AI_FENCE_BASELINE_REL, JSON.stringify({ cronSchedules: { 'server/services/scheduler.js': 1 }, internalsExports: {} }) + '\n');
      git(['add', '.']);
      git(['commit', '--no-verify', '-m', 'shrink']);

      const okRes = runAiFenceChecks({ cwd: tmp, env: cleanEnv(), baseRef: 'main', headRef: 'HEAD' });
      expect(okRes.ok).toBe(true);

      // Follow-up branch push that restores a previously-shrunk cap (1 -> 2, still <= main's 2) blocks against remoteSha
      const shrunkSha = git(['rev-parse', 'HEAD']).trim();
      write(AI_FENCE_BASELINE_REL, JSON.stringify({ cronSchedules: { 'server/services/scheduler.js': 2 }, internalsExports: {} }) + '\n');
      git(['add', '.']);
      git(['commit', '--no-verify', '-m', 're-inflate-cap']);
      const followUpRes = runAiFenceChecks({ cwd: tmp, env: cleanEnv(), baseRef: 'main', headRef: 'HEAD', remoteSha: shrunkSha });
      expect(followUpRes.ok).toBe(false);
      expect(followUpRes.baselineErrors).toHaveLength(1);

      // Missing merge-base fails closed on branch pushes even when remoteSha resolves or baselineAccepted is set
      const missingBaseRes = runAiFenceChecks({
        cwd: tmp, env: cleanEnv(), baseRef: 'refs/remotes/origin/nonexistent', headRef: 'HEAD', remoteSha: shrunkSha, baselineAccepted: true,
      });
      expect(missingBaseRes.ok).toBe(false);
      expect(missingBaseRes.baselineErrors[0]).toMatch(/cannot resolve merge-base/);

      // Immutable commit-message trailers waive god-file and baseline checks for both PRs and direct main pushes
      write('server/routes/big.js', baseText + Array.from({ length: 80 }, (_, i) => `const z${i} = ${i};`).join('\n') + '\n');
      write(AI_FENCE_BASELINE_REL, JSON.stringify({ cronSchedules: { 'server/services/scheduler.js': 3 }, internalsExports: {} }) + '\n');
      git(['add', '.']);
      git(['commit', '--no-verify', '-m', 'hotfix\n\nGOD_FILE_ACCEPTED: server/routes/big.js:launch hotfix\nAI_FENCE_BASELINE_ACCEPTED=approved']);
      const trailerRes = runAiFenceChecks({ cwd: tmp, env: cleanEnv(), baseRef: 'main', headRef: 'HEAD' });
      expect(trailerRes.ok).toBe(true);
      expect(trailerRes.godAccepted).toHaveLength(1);
      const mainTrailerRes = runAiFenceChecks({ cwd: tmp, env: cleanEnv(), baseRef: 'main', headRef: 'HEAD', skipGodFile: true });
      expect(mainTrailerRes.ok).toBe(true);
    });
  });

  describe('extractCommitTrailerOverride & CI gates wiring', () => {
    test('reads overrides only from each commit trailing metadata block and ignores body prose, bullets, and indented examples', () => {
      const commitWithProseOnly = [
        'fix(fences): document override syntax',
        '',
        'AI_FENCE_BASELINE_ACCEPTED=must-not-fire-in-body',
        '  GOD_FILE_ACCEPTED=server/routes/indented.js:ignored',
        '- COMPLEXITY_ACCEPTED=server/routes/bullet.js:ignored',
        '',
        'Final paragraph is normal prose, not trailers.',
      ].join('\n');

      const commitWithTrailers = [
        'hotfix(dispatch): patch launch edge case',
        '',
        'Body mentions AI_FENCE_BASELINE_ACCEPTED=ignored-in-body.',
        '',
        'GOD_FILE_ACCEPTED: "server/routes/big.js:launch hotfix"',
        'COMPLEXITY_ACCEPTED=server/routes/a.js:fnA',
        'Signed-off-by: Waves Bot <bot@waves.local>',
      ].join('\n');

      const secondCommitWithTrailer = [
        'hotfix(dispatch): follow-up',
        '',
        'COMPLEXITY_ACCEPTED: server/routes/b.js:fnB',
      ].join('\n');

      const log = `${commitWithProseOnly}\0${commitWithTrailers}\0${secondCommitWithTrailer}\0`;
      expect(extractCommitTrailerOverride(log, 'AI_FENCE_BASELINE_ACCEPTED')).toBe('');
      expect(extractCommitTrailerOverride(log, 'GOD_FILE_ACCEPTED')).toBe('server/routes/big.js:launch hotfix');
      expect(extractCommitTrailerOverride(log, 'COMPLEXITY_ACCEPTED')).toBe('server/routes/a.js:fnA,server/routes/b.js:fnB');
    });

    test('tests.yml gates job runs AI code fences and complexity gate on both PRs and direct pushes to main', () => {
      const yml = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/tests.yml'), 'utf8');
      const gatesIdx = yml.indexOf('\n  gates:\n');
      expect(gatesIdx).toBeGreaterThan(-1);
      const gatesBlock = yml.slice(gatesIdx);
      expect(gatesBlock).toContain('node scripts/check-ai-fences.js --base "origin/${BASE_REF}" --head HEAD');
      expect(gatesBlock).toContain('node scripts/check-ai-fences.js --base "$BEFORE_SHA" --remote "$BEFORE_SHA" --head HEAD --skip-god-file');
      expect(gatesBlock).toContain('node scripts/check-changed-complexity.js --base "origin/${BASE_REF}" --head HEAD --block');
      expect(gatesBlock).toContain('node scripts/check-changed-complexity.js --base "$BEFORE_SHA" --head HEAD --block');
    });
  });
});
