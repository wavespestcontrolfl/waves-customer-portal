// End-to-end tests for the pre-push test guardrails & owner-locked golden
// answer keys (scripts/hooks/pre-push + scripts/check-test-guards.js).
// Runs real git against throwaway repos with SKIP_CODEX_REVIEW=1.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOOKS_DIR = path.resolve(__dirname, '..', '..', 'scripts', 'hooks');
const GOLDEN = 'server/tests/pricing-engine.baseline.json';
const LOCK_MANIFEST = 'scripts/locked-golden-files.json';
const BASELINE = 'server/tests/fixtures/test-guard-baselines.json';

function cleanGitEnv(extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('GIT_')) out[k] = v;
  }
  return {
    ...out,
    ...extra,
    GIT_AUTHOR_NAME: 'guard-test',
    GIT_AUTHOR_EMAIL: 'guard@example.invalid',
    GIT_COMMITTER_NAME: 'guard-test',
    GIT_COMMITTER_EMAIL: 'guard@example.invalid',
    SKIP_CODEX_REVIEW: '1',
    SKIP_PR_OVERLAP: '1',
    SKIP_CHANGED_COMPLEXITY: '1',
    SKIP_RELATED_TESTS: '1',
    SKIP_PUBLIC_CONTRACT_CHECK: '1',
    SKIP_SQL_IDENTIFIER_CHECK: '1',
  };
}

function git(cwd, args, env = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanGitEnv(env),
  });
}

function pushResult(cwd, env = {}, target = 'HEAD:refs/heads/feat-branch') {
  try {
    git(cwd, ['push', 'origin', target], env);
    return { ok: true, stderr: '' };
  } catch (e) {
    return { ok: false, stderr: String(e.stderr || '') };
  }
}

function writeAndCommit(cwd, files, message) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(cwd, rel);
    if (body === null) {
      fs.rmSync(full);
    } else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
  }
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-q', '-m', message]);
}

function resetBranch(cwd, name) {
  git(cwd, ['checkout', '-q', '-B', name, 'origin/main']);
}

let root;
let remote;
let work;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-guards-hook-'));
  remote = path.join(root, 'remote.git');
  work = path.join(root, 'work');
  git(root, ['init', '-q', '--bare', '--initial-branch=main', remote]);
  git(root, ['clone', '-q', remote, work]);
  git(work, ['config', 'core.hooksPath', HOOKS_DIR]);
  git(work, ['checkout', '-q', '-b', 'main']);
  writeAndCommit(work, {
    [LOCK_MANIFEST]: JSON.stringify({ files: [LOCK_MANIFEST, GOLDEN] }, null, 2) + '\n',
    [GOLDEN]: JSON.stringify({ pest_quarterly: 120 }, null, 2) + '\n',
    [BASELINE]: JSON.stringify({
      featureGatesMocks: { 'server/tests/legacy-fg.test.js': 1 },
      sourceCharSlice: { 'server/tests/legacy-slice.test.js': 2 },
    }, null, 2) + '\n',
    'server/tests/legacy-fg.test.js': "jest.mock('../config/feature-gates', () => ({ isEnabled: () => false }));\n",
    'server/tests/legacy-slice.test.js': "const s = fs.readFileSync(p, 'utf8'); s.slice(0, 10); s.indexOf('a');\n",
  }, 'seed locked golden & baseline');
  git(work, ['push', '-q', 'origin', 'HEAD:main']);
  git(work, ['fetch', '-q', 'origin']);
});

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('pre-push test guardrails & owner-locked golden answer keys', () => {
  test('blocks modifying a locked golden file without ALLOW_GOLDEN_EDIT=1, and allows with it', () => {
    resetBranch(work, 'edit-golden');
    writeAndCommit(work, { [GOLDEN]: JSON.stringify({ pest_quarterly: 99 }, null, 2) + '\n' }, 'rewrite pricing baseline');

    const blocked = pushResult(work, {}, 'HEAD:refs/heads/edit-golden');
    expect(blocked.ok).toBe(false);
    expect(blocked.stderr).toMatch(/\[golden-lock\] BLOCKED/);
    expect(blocked.stderr).toContain(GOLDEN);

    const allowed = pushResult(work, { ALLOW_GOLDEN_EDIT: '1' }, 'HEAD:refs/heads/edit-golden');
    expect(allowed.ok).toBe(true);

    // Follow-up unrelated commit on the same branch preserves the prior golden approval
    writeAndCommit(work, { 'server/tests/unrelated-ok.test.js': "test('ok', () => expect(1).toBe(1));\n" }, 'unrelated follow-up');
    const followUp = pushResult(work, {}, 'HEAD:refs/heads/edit-golden');
    expect(followUp.ok).toBe(true);

    // Reverting the approved golden file back to unchanged origin/main still requires approval
    writeAndCommit(work, { [GOLDEN]: JSON.stringify({ pest_quarterly: 120 }, null, 2) + '\n' }, 'unapproved revert to main');
    const reverted = pushResult(work, {}, 'HEAD:refs/heads/edit-golden');
    expect(reverted.ok).toBe(false);
    expect(reverted.stderr).toMatch(/\[golden-lock\] BLOCKED/);
  });

  test('blocks deleting a locked golden file or removing it from locked-golden-files.json', () => {
    resetBranch(work, 'bypass-manifest');
    writeAndCommit(work, {
      [LOCK_MANIFEST]: JSON.stringify({ files: [] }, null, 2) + '\n',
      [GOLDEN]: null,
    }, 'try to unlock and delete golden');

    const blocked = pushResult(work, {}, 'HEAD:refs/heads/bypass-manifest');
    expect(blocked.ok).toBe(false);
    expect(blocked.stderr).toMatch(/\[golden-lock\] BLOCKED/);
    expect(blocked.stderr).toContain(LOCK_MANIFEST);
    expect(blocked.stderr).toContain(GOLDEN);
  });

  test('blocks raising or adding caps in test-guard-baselines.json, while allowing shrinking', () => {
    resetBranch(work, 'grow-baseline');
    writeAndCommit(work, {
      [BASELINE]: JSON.stringify({
        featureGatesMocks: { 'server/tests/legacy-fg.test.js': 1, 'server/tests/new.test.js': 1 },
        sourceCharSlice: { 'server/tests/legacy-slice.test.js': 2 },
      }, null, 2) + '\n',
    }, 'grow baseline');
    const blocked = pushResult(work, {}, 'HEAD:refs/heads/grow-baseline');
    expect(blocked.ok).toBe(false);
    expect(blocked.stderr).toMatch(/test-guard-baselines\.json is shrink-only/);

    // Owner-approved baseline increase + new brittle test succeeds, and an unrelated follow-up push stays allowed
    writeAndCommit(work, {
      'server/tests/new.test.js': "jest.mock('../config/feature-gates', () => ({ isEnabled: () => true }));\n",
    }, 'add approved feature-gates mock matching raised cap');
    expect(pushResult(work, { ALLOW_GOLDEN_EDIT: '1' }, 'HEAD:refs/heads/grow-baseline').ok).toBe(true);
    writeAndCommit(work, { 'server/tests/follow-up-ok.test.js': "test('ok', () => expect(1).toBe(1));\n" }, 'unrelated follow-up after approved cap');
    expect(pushResult(work, {}, 'HEAD:refs/heads/grow-baseline').ok).toBe(true);

    resetBranch(work, 'shrink-baseline-mismatch');
    writeAndCommit(work, {
      [BASELINE]: JSON.stringify({
        featureGatesMocks: {},
        sourceCharSlice: { 'server/tests/legacy-slice.test.js': 1 },
      }, null, 2) + '\n',
    }, 'shrink baseline without removing mocks');
    const mismatch = pushResult(work, {}, 'HEAD:refs/heads/shrink-baseline-mismatch');
    expect(mismatch.ok).toBe(false);
    expect(mismatch.stderr).toMatch(/no-feature-gates-mock/);

    resetBranch(work, 'shrink-baseline');
    writeAndCommit(work, {
      [BASELINE]: JSON.stringify({
        featureGatesMocks: {},
        sourceCharSlice: { 'server/tests/legacy-slice.test.js': 1 },
      }, null, 2) + '\n',
      'server/tests/legacy-fg.test.js': "test('cleaned up', () => expect(1).toBe(1));\n",
      'server/tests/legacy-slice.test.js': "const s = fs.readFileSync(p, 'utf8'); s.slice(0, 10);\n",
    }, 'shrink baseline and clean legacy tests');
    const shrunk = pushResult(work, {}, 'HEAD:refs/heads/shrink-baseline');
    expect(shrunk.ok).toBe(true);

    // Follow-up commit cannot re-raise cap back to main's exact baseline after branch reduced it
    writeAndCommit(work, {
      [BASELINE]: JSON.stringify({
        featureGatesMocks: { 'server/tests/legacy-fg.test.js': 1 },
        sourceCharSlice: { 'server/tests/legacy-slice.test.js': 2 },
      }, null, 2) + '\n',
    }, 'try to restore full main baseline');
    const reRaised = pushResult(work, {}, 'HEAD:refs/heads/shrink-baseline');
    expect(reRaised.ok).toBe(false);
    expect(reRaised.stderr).toMatch(/test-guard-baselines\.json is shrink-only/);
  });

  test('blocks muted/focused tests with ZERO bypass even when ALLOW_GOLDEN_EDIT=1 is set', () => {
    resetBranch(work, 'muted-test');
    writeAndCommit(work, {
      'server/tests/new-muted.test.js': "test.skip('silently skipped', () => {});\n",
    }, 'add skipped test');

    const blocked = pushResult(work, { ALLOW_GOLDEN_EDIT: '1' }, 'HEAD:refs/heads/muted-test');
    expect(blocked.ok).toBe(false);
    expect(blocked.stderr).toMatch(/\[test-guards\] BLOCKED/);
    expect(blocked.stderr).toMatch(/no-muted-tests/);
  });

  test('allows dynamic conditional DB skips and env-var gate tests', () => {
    resetBranch(work, 'clean-new-test');
    writeAndCommit(work, {
      'server/tests/new-clean.test.js': [
        'const SKIP = !process.env.DATABASE_URL;',
        "(SKIP ? describe.skip : describe)('pg check', () => {",
        "  beforeEach(() => { process.env.GATE_DEMO = 'true'; });",
        "  test('works', () => expect(process.env.GATE_DEMO).toBe('true'));",
        '});',
      ].join('\n') + '\n',
    }, 'add clean test');

    const ok = pushResult(work, {}, 'HEAD:refs/heads/clean-new-test');
    expect(ok.ok).toBe(true);
  });

  test('blocks new feature-gates mock and new readFileSync char-slice guard', () => {
    resetBranch(work, 'new-fg-mock');
    writeAndCommit(work, {
      'server/tests/new-fg.test.js': "jest.mock('../config/feature-gates', () => ({ isEnabled: () => true }));\n",
    }, 'add feature-gates mock');
    const fgBlocked = pushResult(work, {}, 'HEAD:refs/heads/new-fg-mock');
    expect(fgBlocked.ok).toBe(false);
    expect(fgBlocked.stderr).toMatch(/no-feature-gates-mock/);

    resetBranch(work, 'new-slice');
    writeAndCommit(work, {
      'server/tests/new-slice.test.js': "const s = fs.readFileSync(require.resolve('../routes/a'), 'utf8'); expect(s.slice(0, 200)).toContain('x');\n",
    }, 'add source slice guard');
    const sliceBlocked = pushResult(work, {}, 'HEAD:refs/heads/new-slice');
    expect(sliceBlocked.ok).toBe(false);
    expect(sliceBlocked.stderr).toMatch(/no-source-char-slice-guard/);
  });

  test('allows merging unchanged origin/main edits to a locked golden file', () => {
    resetBranch(work, 'feature-behind-main');
    writeAndCommit(work, { 'server/tests/feature-ok.test.js': "test('ok', () => expect(1).toBe(1));\n" }, 'feature commit');
    const featureHead = git(work, ['rev-parse', 'HEAD']).trim();

    // Owner updates locked golden file on main with ALLOW_GOLDEN_EDIT=1
    git(work, ['checkout', '-q', 'main']);
    writeAndCommit(work, { [GOLDEN]: JSON.stringify({ pest_quarterly: 125 }, null, 2) + '\n' }, 'owner pricing update');
    expect(pushResult(work, { ALLOW_GOLDEN_EDIT: '1' }, 'HEAD:main').ok).toBe(true);
    git(work, ['fetch', '-q', 'origin']);

    // Feature branch merges main (carrying main's exact golden file) and pushes cleanly
    git(work, ['checkout', '-q', '-B', 'feature-behind-main', featureHead]);
    git(work, ['merge', '-q', '--no-edit', 'origin/main']);
    const merged = pushResult(work, {}, 'HEAD:refs/heads/feature-behind-main');
    expect(merged.ok).toBe(true);
  });

  test('blocks muted tests in Vitest .spec.jsx and .test.tsx client files', () => {
    const clientRoot = 'client/src';
    resetBranch(work, 'vitest-spec-muted');
    writeAndCommit(work, {
      [`${clientRoot}/pages/Demo.spec.jsx`]: "import { test as t } from 'vitest'; t['only']('focused', () => {});\n",
    }, 'add muted spec.jsx');
    const specBlocked = pushResult(work, {}, 'HEAD:refs/heads/vitest-spec-muted');
    expect(specBlocked.ok).toBe(false);
    expect(specBlocked.stderr).toMatch(/no-muted-tests/);

    resetBranch(work, 'vitest-tsx-muted');
    writeAndCommit(work, {
      [`${clientRoot}/pages/Demo.test.tsx`]: "test['skip']('skipped tsx', () => {});\n",
    }, 'add muted test.tsx');
    const tsxBlocked = pushResult(work, {}, 'HEAD:refs/heads/vitest-tsx-muted');
    expect(tsxBlocked.ok).toBe(false);
    expect(tsxBlocked.stderr).toMatch(/no-muted-tests/);
  });

  test('blocks force-pushing main backward to revert a locked golden file', () => {
    const rewindRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'test-guards-rewind-'));
    try {
      const rRemote = path.join(rewindRoot, 'remote.git');
      const rWork = path.join(rewindRoot, 'work');
      git(rewindRoot, ['init', '-q', '--bare', '--initial-branch=main', rRemote]);
      git(rewindRoot, ['clone', '-q', rRemote, rWork]);
      git(rWork, ['config', 'core.hooksPath', HOOKS_DIR]);
      git(rWork, ['checkout', '-q', '-b', 'main']);
      writeAndCommit(rWork, {
        [LOCK_MANIFEST]: JSON.stringify({ files: [LOCK_MANIFEST, GOLDEN] }, null, 2) + '\n',
        [GOLDEN]: JSON.stringify({ pest_quarterly: 120 }, null, 2) + '\n',
      }, 'initial pricing baseline');
      git(rWork, ['push', '-q', 'origin', 'HEAD:main']);
      const firstMain = git(rWork, ['rev-parse', 'HEAD']).trim();

      writeAndCommit(rWork, { [GOLDEN]: JSON.stringify({ pest_quarterly: 130 }, null, 2) + '\n' }, 'approved pricing update');
      expect(pushResult(rWork, { ALLOW_GOLDEN_EDIT: '1' }, 'HEAD:main').ok).toBe(true);
      git(rWork, ['fetch', '-q', 'origin']);

      git(rWork, ['checkout', '-q', '-B', 'rewind-main', firstMain]);
      const blocked = pushResult(rWork, {}, '+HEAD:refs/heads/main');
      expect(blocked.ok).toBe(false);
      expect(blocked.stderr).toMatch(/\[golden-lock\] BLOCKED/);
      expect(blocked.stderr).toContain(GOLDEN);
    } finally {
      fs.rmSync(rewindRoot, { recursive: true, force: true });
    }
  });

  test('blocks a branch predating the baseline from adding higher caps vs origin/main', () => {
    const preBaselineRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'test-guards-stale-'));
    try {
      const staleRemote = path.join(preBaselineRoot, 'remote.git');
      const staleWork = path.join(preBaselineRoot, 'work');
      git(preBaselineRoot, ['init', '-q', '--bare', '--initial-branch=main', staleRemote]);
      git(preBaselineRoot, ['clone', '-q', staleRemote, staleWork]);
      git(staleWork, ['config', 'core.hooksPath', HOOKS_DIR]);
      git(staleWork, ['checkout', '-q', '-b', 'main']);
      writeAndCommit(staleWork, { 'server/index.js': 'module.exports = 1;\n' }, 'base before baseline');
      git(staleWork, ['push', '-q', 'origin', 'HEAD:main']);
      const preBaseSha = git(staleWork, ['rev-parse', 'HEAD']).trim();

      writeAndCommit(staleWork, {
        [BASELINE]: JSON.stringify({ featureGatesMocks: { 'server/tests/old.test.js': 1 }, sourceCharSlice: {} }, null, 2) + '\n',
      }, 'main adds baseline');
      git(staleWork, ['push', '-q', 'origin', 'HEAD:main']);
      git(staleWork, ['fetch', '-q', 'origin']);

      git(staleWork, ['checkout', '-q', '-B', 'stale-branch', preBaseSha]);
      writeAndCommit(staleWork, {
        [BASELINE]: JSON.stringify({ featureGatesMocks: { 'server/tests/old.test.js': 2 }, sourceCharSlice: {} }, null, 2) + '\n',
      }, 'stale branch adds raised baseline');

      const blocked = pushResult(staleWork, {}, 'HEAD:refs/heads/stale-branch');
      expect(blocked.ok).toBe(false);
      expect(blocked.stderr).toMatch(/test-guard-baselines\.json is shrink-only/);
    } finally {
      fs.rmSync(preBaselineRoot, { recursive: true, force: true });
    }
  });

  test('fails closed when an existing repo lacks origin/main locally', () => {
    const { runChecks } = require('../../scripts/check-test-guards');
    const missingBase = runChecks({
      cwd: work,
      baseRef: 'origin/nonexistent-main',
      headRef: 'HEAD',
      remoteSha: '',
      mainFresh: false,
      allowGoldenEdit: false,
    });
    expect(missingBase.ok).toBe(false);
    expect(missingBase.errors.join('\n')).toMatch(/missing locally in an existing repo/);
  });
});
