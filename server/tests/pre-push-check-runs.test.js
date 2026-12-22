// The pre-push hook's push-check log (scripts/lib/check-runs.sh and
// scripts/lib/check-outcome.js): one line per check per pushed commit, saying
// ran, blocked, skipped, bypassed or crashed.
// Credible regressions this pins:
// - a check that broke or could not check reads as one that passed (they all
//   exit 0, which is why nobody saw the SQL check stop working);
// - recording changes the push verdict, prints, or hangs on a pipe;
// - the hook tests' throwaway repos, or a machine without ~/.claude/logs, get a log.
// Runs the real hook, copied into a throwaway repo with stand-in check scripts.
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const ZERO = '0'.repeat(40);
const CHECK_SCRIPTS = {
  'changed-complexity': 'check-changed-complexity.js',
  'related-tests': 'run-related-tests.js',
  'public-contract': 'check-public-contract-touch.js',
  'sql-identifiers': 'check-sql-identifiers.js',
  'static-ratchets': 'check-static-ratchets.js',
  'ai-fences': 'check-ai-fences.js',
};
const reports = (result, why, code) => `require('./lib/check-outcome').reportOutcome('${result}', '${why}'); process.exit(${code});\n`;

let root; let work; let home; let codeSha; let docsSha; let migrationSha;

function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(GIT_|SKIP_|CODEX_REVIEW|SPLIT_|WAVES_CHECK)/.test(key)) env[key] = value;
  }
  return {
    ...env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'check-runs-test', GIT_AUTHOR_EMAIL: 'check-runs@example.invalid',
    GIT_COMMITTER_NAME: 'check-runs-test', GIT_COMMITTER_EMAIL: 'check-runs@example.invalid', ...extra,
  };
}

const git = (args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanEnv() }).trim();
const logFile = () => path.join(home, '.claude', 'logs', 'check-runs.jsonl');
const setScript = (check, body) => fs.writeFileSync(path.join(work, 'scripts', CHECK_SCRIPTS[check]), body);

function push({ sha = codeSha, refs = ['refs/heads/feature'], env = {}, hook = path.join(work, 'scripts/hooks/pre-push') } = {}) {
  const run = spawnSync('bash', [hook, 'origin'], {
    cwd: work, encoding: 'utf8', timeout: 60000,
    input: refs.map((ref) => `refs/heads/feature ${sha} ${ref} ${ZERO}\n`).join(''),
    env: cleanEnv({ HOME: home, SKIP_CODEX_REVIEW: '1', SKIP_PR_OVERLAP: '1', RUN_RELATED_TESTS_LOCALLY: '1', ...env }),
  });
  const rows = fs.existsSync(logFile()) && fs.statSync(logFile()).isFile()
    ? fs.readFileSync(logFile(), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  return { status: run.status, output: run.stdout + run.stderr, rows, row: (check) => rows.find((r) => r.check === check) };
}

function commit(branch, file, body) {
  git(['checkout', '-q', '-B', branch, 'origin/main']);
  fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  fs.writeFileSync(path.join(work, file), body);
  git(['add', file]);
  git(['commit', '-q', '-m', branch]);
  return git(['rev-parse', 'HEAD']);
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-runs-'));
  work = path.join(root, 'work');
  home = path.join(root, 'home');
  for (const rel of ['scripts/hooks/pre-push', 'scripts/lib/check-runs.sh', 'scripts/lib/check-outcome.js']) {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO, rel), path.join(work, rel));
  }
  fs.writeFileSync(path.join(work, 'scripts/compat-shim-baseline.json'), '{}\n');
  execFileSync('git', ['init', '-q', '--bare', path.join(root, 'remote.git')], { env: cleanEnv() });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'core.hooksPath', path.join(root, 'no-hooks')]);
  git(['remote', 'add', 'origin', path.join(root, 'remote.git')]);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'base']);
  git(['push', '-q', 'origin', 'main']);
  git(['fetch', '-q', 'origin']);
  docsSha = commit('docs', 'docs/a.md', 'words\n');
  migrationSha = commit('migration', 'server/models/migrations/20260101000001_a.js', 'exports.up = () => {};\n');
  codeSha = commit('feature', 'server/a.js', 'module.exports = 1;\n');
}, 120000);

afterAll(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

beforeEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(path.join(home, '.claude', 'logs'), { recursive: true });
  for (const check of Object.keys(CHECK_SCRIPTS)) setScript(check, reports('ran', 'passed', 0));
});

describe('pre-push check log', () => {
  test('ran: every check that looked at the commit leaves one line in the agreed form', () => {
    const run = push();
    expect(run.status).toBe(0);
    expect(run.rows.map((r) => r.check).sort()).toEqual([...Object.keys(CHECK_SCRIPTS), 'split-cap'].sort());
    for (const row of run.rows) {
      expect(row).toEqual({ epoch: expect.any(Number), check: row.check, result: 'ran', why: 'passed', sha: codeSha });
      expect(Math.abs(row.epoch - Date.now() / 1000)).toBeLessThan(120);
    }
    expect(push({ sha: migrationSha }).row('migration-guard')).toMatchObject({ result: 'ran', sha: migrationSha });
  });

  test('blocked: the check that stops the push is recorded, and the later ones never ran', () => {
    setScript('related-tests', reports('blocked', 'server tests failed', 1));
    const run = push();
    expect(run.status).toBe(1);
    expect(run.row('related-tests')).toMatchObject({ result: 'blocked', why: 'server tests failed' });
    expect(run.row('sql-identifiers')).toBeUndefined();
  });

  test('blocked: the size cap', () => {
    const run = push({ env: { SPLIT_BLOCK_LINES: '1', SPLIT_WARN_LINES: '0' }, sha: commit('big', 'server/b.js', 'a();\nb();\nc();\n') });
    expect(run.status).toBe(1);
    expect(run.row('split-cap')).toMatchObject({ result: 'blocked', why: '3 code lines, cap 1' });
  });

  test('skipped: a check that exits 0 without checking says so, and odd characters keep the line valid', () => {
    setScript('sql-identifiers', reports('skipped', 'test database: role "x\\\\y" \u2014 missing', 0));
    const run = push();
    expect(run.status).toBe(0);
    expect(run.row('sql-identifiers')).toMatchObject({ result: 'skipped', why: 'test database: role xy  missing' });
  });

  test('skipped: a missing script and a missing base are recorded for each check', () => {
    fs.rmSync(path.join(work, 'scripts', CHECK_SCRIPTS['public-contract']));
    expect(push().row('public-contract')).toMatchObject({ result: 'skipped', why: 'check-public-contract-touch.js is missing' });
    fs.rmSync(logFile());
    const run = push({ env: { CODEX_REVIEW_BASE: 'origin/nowhere' } });
    for (const check of ['changed-complexity', 'related-tests', 'sql-identifiers']) {
      expect(run.row(check)).toMatchObject({ result: 'skipped', why: 'origin/nowhere is not in this clone' });
    }
    expect(run.status).toBe(0);
  });

  test('bypassed: each SKIP_ variable is recorded', () => {
    const vars = {
      'migration-guard': 'SKIP_MIGRATION_GUARD', 'static-ratchets': 'SKIP_STATIC_RATCHETS', 'changed-complexity': 'SKIP_CHANGED_COMPLEXITY',
      'related-tests': 'SKIP_RELATED_TESTS', 'public-contract': 'SKIP_PUBLIC_CONTRACT_CHECK', 'ai-fences': 'SKIP_AI_FENCES',
    };
    const env = Object.fromEntries(Object.values(vars).map((name) => [name, '1']));
    const run = push({ env, sha: migrationSha });
    for (const [check, why] of Object.entries(vars)) expect(run.row(check)).toMatchObject({ result: 'bypassed', why });
    fs.rmSync(logFile());
    expect(push({ env: { SKIP_SQL_IDENTIFIER_CHECK: '1' } }).row('sql-identifiers')).toMatchObject({ result: 'bypassed' });
  });

  test('crashed: an unexpected exit, a thrown error and a silent exit 0 are not passes, and the verdict stays as it was', () => {
    setScript('changed-complexity', 'process.exit(2);\n');
    setScript('public-contract', 'process.exit(0);\n');
    let run = push();
    expect(run.status).toBe(0);
    expect(run.output).toContain('the check could not run (exit 2)');
    expect(run.row('changed-complexity')).toMatchObject({ result: 'crashed', why: 'ended with exit code 2 and no matching result' });
    expect(run.row('public-contract')).toMatchObject({ result: 'crashed' });
    fs.rmSync(logFile());
    setScript('related-tests', "throw new Error('broken');\n");
    run = push();
    expect(run.status).toBe(1);
    expect(run.row('related-tests')).toMatchObject({ result: 'crashed' });
  });

  test('nothing relevant changed: no line, also with a SKIP_ variable set', () => {
    setScript('sql-identifiers', reports('none', '', 0));
    expect(push().row('sql-identifiers')).toBeUndefined();
    fs.rmSync(logFile());
    expect(push({ sha: docsSha, env: { SKIP_RELATED_TESTS: '1', SKIP_AI_FENCES: '1', SKIP_MIGRATION_GUARD: '1' } })
      .rows.filter((r) => ['related-tests', 'ai-fences', 'migration-guard', 'split-cap'].includes(r.check))).toEqual([]);
  });

  test('GitHub runs the related tests: a normal push does not run them here and writes no line', () => {
    setScript('related-tests', reports('blocked', 'server tests failed', 1));
    const run = push({ env: { RUN_RELATED_TESTS_LOCALLY: '' } });
    expect(run.status).toBe(0);
    expect(run.row('related-tests')).toBeUndefined();
    expect(run.output).toContain('GitHub runs the related tests for this push');
  });

  test('one commit pushed to two branches is one line per check', () => {
    const { rows } = push({ refs: ['refs/heads/one', 'refs/heads/two'] });
    expect(new Set(rows.map((r) => r.check)).size).toBe(rows.length);
  });

  test('log folder missing: the push is unchanged and nothing is created', () => {
    setScript('sql-identifiers', reports('blocked', 'x', 1));
    const logged = push();
    fs.rmSync(path.join(home, '.claude'), { recursive: true });
    const plain = push();
    expect(plain).toMatchObject({ status: logged.status, output: logged.output, rows: [] });
    expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
  });

  test('a log that is a pipe or a link is left alone, and a big one keeps its newest lines', () => {
    const plain = push().output;
    fs.rmSync(logFile());
    execFileSync('mkfifo', [logFile()]);
    expect(push()).toMatchObject({ status: 0, output: plain });
    fs.rmSync(logFile());
    fs.symlinkSync(path.join(home, 'elsewhere'), logFile());
    expect(push()).toMatchObject({ status: 0, output: plain });
    expect(fs.existsSync(path.join(home, 'elsewhere'))).toBe(false);
    fs.rmSync(logFile());
    fs.writeFileSync(logFile(), `{"epoch": 1, "why": "${'x'.repeat(470)}"}\n`.repeat(12000));
    const { rows } = push();
    expect(rows.length).toBeLessThan(10020);
    expect(rows.at(-1).sha).toBe(codeSha);
  });

  test('a repo other than the hook\'s own, and a run with no ref, write nothing', () => {
    expect(push({ hook: path.join(REPO, 'scripts/hooks/pre-push'), env: { SKIP_STATIC_RATCHETS: '1', SKIP_AI_FENCES: '1' } }).rows).toEqual([]);
    expect(push({ refs: [] }).rows).toEqual([]);
  });
});

// The real scripts, asked the way the hook asks them.
describe('the check scripts say what they did', () => {
  function outcome(script, { base = 'HEAD', head = 'HEAD', env = {} } = {}) {
    const run = spawnSync(process.execPath, [path.join(REPO, 'scripts', script), '--base', base, '--head', head], {
      cwd: REPO, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: cleanEnv({ WAVES_CHECK_OUTCOME_FD: '3', ...env }),
    });
    return { code: run.status, said: run.output[3].trim().split('\t') };
  }
  const noDiff = Object.values(CHECK_SCRIPTS).filter((s) => s !== 'check-ai-fences.js');

  test.each(noDiff)('%s: nothing changed', (script) => {
    expect(outcome(script)).toEqual({ code: 0, said: ['none'] });
  });

  test.each([['check-sql-identifiers.js', 0], ['check-public-contract-touch.js', 0], ['run-related-tests.js', 0],
    ['check-changed-complexity.js', 2], ['check-static-ratchets.js', 1], ['check-ai-fences.js', 1]])('%s: no base to compare with is skipped, exit %i as before', (script, code) => {
    const run = outcome(script, { base: 'refs/heads/no-such-base' });
    expect(run.code).toBe(code);
    expect(run.said[0]).toBe('skipped');
  });

  test('check-ai-fences.js: a clean commit ran', () => {
    expect(outcome('check-ai-fences.js')).toEqual({ code: 0, said: ['ran', 'passed'] });
  });

  test('check-sql-identifiers.js: a database it cannot reach is skipped, with the reason', () => {
    // An empty tree as the base makes every server file a changed one. merge-base needs a commit, so wrap it.
    const tree = execFileSync('git', ['hash-object', '-t', 'tree', os.devNull], { cwd: REPO, encoding: 'utf8' }).trim();
    const headTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: REPO, encoding: 'utf8' }).trim();
    const make = (args) => execFileSync('git', ['commit-tree', '-m', 'x', ...args], { cwd: REPO, encoding: 'utf8', env: cleanEnv() }).trim();
    execFileSync('git', ['write-tree'], { cwd: REPO, env: { ...cleanEnv(), GIT_INDEX_FILE: path.join(root, 'empty-index') } });
    const base = make([tree]);
    const run = outcome('check-sql-identifiers.js', {
      base, head: make([headTree, '-p', base]), env: { SQL_IDENTIFIER_DATABASE_URL: 'postgresql://127.0.0.1:1/none' },
    });
    expect(run.code).toBe(0);
    expect(run.said[0]).toBe('skipped');
    expect(run.said[1]).toMatch(/^test database: .*ECONNREFUSED/);
  });
});
