// Several PRs share one full test run (docs/merge-lock.md). Too loose and an untested change goes live;
// too strict and a PR waits forever.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '../..');
const { plan, build, clashes, expired } = require('../../scripts/merge-batch');
const { members, batchRuns, CONTEXT } = require('../../scripts/merge-ready/batch');
const { decide } = require('../../scripts/merge-ready/decide');
const read = (name) => fs.readFileSync(path.join(ROOT, '.github/workflows', name), 'utf8');

describe('which PRs go together', () => {
  const pr = (number, area = 'client', alone = false) => ({ number, area, alone });
  const numbers = (...args) => plan(...args).map((g) => g.map((p) => p.number));

  test('at most four, and only PRs that need the same tests', () => {
    expect(numbers([1, 2, 3, 4, 5].map((n) => pr(n)), 9)).toEqual([[1, 2, 3, 4], [5]]);
    expect(numbers([pr(1), pr(2, 'server'), pr(3), pr(4, 'server')], 9)).toEqual([[1, 3], [2, 4]]);
  });
  test('after a red batch each PR goes alone, before the others', () => {
    expect(numbers([pr(1), pr(2, 'client', true), pr(3, 'client', true)], 9)).toEqual([[2], [3], [1]]);
  });
  test('never more batches than there is room for', () => {
    const waiting = [pr(1), pr(2, 'server')];
    expect(numbers(waiting, 1)).toEqual([[1]]);
    expect(numbers(waiting, 0)).toEqual([]);
    expect(numbers(waiting, -2)).toEqual([]);
  });
});

test('only old batch branches are deleted', () => {
  const now = Date.UTC(2026, 11, 24, 12);
  const old = 'refs/heads/merge-batch/20261219-101010-12-34';
  expect(expired([old, 'refs/heads/merge-batch/20261223-101010-12', 'refs/heads/merge-batch/notes', 'refs/heads/main', 'refs/heads/x/merge-batch/20261219-101010-1'], now)).toEqual([old]);
});

describe('a batch in git', () => {
  let dir; let git; let base; let a; let b; let clash;
  const branch = (name, file, text) => {
    git('checkout', '-qb', name, base);
    fs.writeFileSync(path.join(dir, file), text);
    git('add', '.');
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD').trim();
  };
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-batch-'));
    git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    git.try = (...args) => { try { return git(...args); } catch { return null; } };
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 't'); git('config', 'user.email', 't@t');
    fs.writeFileSync(path.join(dir, 'one.txt'), 'one\n');
    git('add', '.'); git('commit', '-qm', 'base');
    base = git('rev-parse', 'HEAD').trim();
    a = branch('a', 'a.txt', 'a\n');
    b = branch('b', 'b.txt', 'b\n');
    clash = branch('clash', 'a.txt', 'other\n');
    git('remote', 'add', 'origin', dir);
    git.base = 'main';
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prs = (...shas) => shas.map((sha, i) => ({ number: i + 1, sha }));

  test('holds every PR, and a PR that conflicts with an earlier one is left out', () => {
    const { tip, included } = build(git, base, prs(a, clash, b));
    expect(included.map((p) => p.sha)).toEqual([a, b]);
    expect(git('ls-tree', '--name-only', tip).trim().split('\n')).toEqual(['a.txt', 'b.txt', 'one.txt']);
    expect(members(git, tip, 'main')).toEqual([a, b]);
  });

  test('a PR that clashes with main is told apart, so it cannot hold a place for good', () => {
    expect(clashes(git, a, clash)).toBe(true);
    expect(clashes(git, a, b)).toBe(false);
    const waitingPr = read('../../scripts/merge-batch/index.js').split('function waitingPr')[1].split('\n}')[0];
    expect(waitingPr).toContain("clashes(pr.git, 'origin/main', pr.sha)");
  });

  test('counts for nobody when a file in it was edited by hand', () => {
    const { tip } = build(git, base, prs(a, b));
    // The right parents, but b's change is missing from the files.
    const first = build(git, base, prs(a)).tip;
    const fake = git('commit-tree', `${first}^{tree}`, '-p', first, '-p', b, '-m', 'fake').trim();
    expect(members(git, fake, 'main')).toBeNull();
    const extra = git('commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'extra').trim();
    expect(members(git, extra, 'main')).toBeNull();
  });

  describe('its run counts for a PR', () => {
    const codexPassed = (head) => ({
      headRefOid: head, labels: { nodes: [{ name: 'owner-exception' }] },
    });
    const now = new Date().toISOString();
    const answer = (sha, tip, run, { on = 'on', askedAt = now } = {}) => {
      process.env.MERGE_BATCH = on;
      const runs = batchRuns({
        sha, git, repo: 'o/r', api: () => [{ context: CONTEXT, description: `In batch ${tip}.`, created_at: askedAt }],
        fetchRuns: () => (run ? [{ run_number: 1, status: 'completed', created_at: now, ...run }] : []),
      });
      return decide({ pr: codexPassed(sha), runs, git }).code;
    };
    afterEach(() => { delete process.env.MERGE_BATCH; });
    let both; let alone;
    beforeAll(() => { both = build(git, base, prs(a, b)).tip; alone = build(git, base, prs(a)).tip; });

    test.each([
      ['green', { conclusion: 'success' }, 'OWNER_EXCEPTION'],
      ['still running', { status: 'in_progress', conclusion: null }, 'TESTS_RUNNING'],
      ['red: tested alone next', { conclusion: 'failure' }, 'TESTS_SPLIT'],
      ['timed out', { conclusion: 'timed_out' }, 'TESTS_RED'],
      ['cancelled: asks again', { conclusion: 'cancelled' }, 'TESTS_MISSING'],
      ['just asked for, not listed yet', null, 'TESTS_RUNNING'],
    ])('%s', (_name, run, want) => expect(answer(a, both, run)).toBe(want));

    test('red when it was tested alone', () => expect(answer(a, alone, { conclusion: 'failure' })).toBe('TESTS_RED'));
    test('never for a commit that is not in it', () => expect(answer(clash, both, { conclusion: 'success' })).toBe('TESTS_MISSING'));
    test('never while batches are off', () => expect(answer(a, both, { conclusion: 'success' }, { on: '' })).toBe('TESTS_MISSING'));
    test('a run that never showed up is asked for again', () => {
      expect(answer(a, both, null, { askedAt: '2026-12-01T00:00:00Z' })).toBe('TESTS_MISSING');
    });
  });
});

describe('the real scripts against a stand-in GitHub', () => {
  const REPO = 'o/r';
  const stamp = '2026-12-24T12:00:00Z';
  let dir; let work; let shas;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const pull = (number, extra = {}) => ({ number, state: 'open', draft: false, labels: [], base: { ref: 'main' }, head: { sha: shas[number], repo: { full_name: REPO } }, ...extra });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-batch-run-'));
    const origin = path.join(dir, 'origin');
    work = path.join(dir, 'work');
    fs.mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    git(origin, 'config', 'user.name', 't'); git(origin, 'config', 'user.email', 't@t'); git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'base');
    shas = {};
    [[1, 'client/one.jsx'], [2, 'client/two.jsx'], [3, '.github/workflows/x.yml'], [4, 'client/four.jsx']].forEach(([n, file]) => {
      git(origin, 'checkout', '-qb', `pr${n}`, 'main');
      fs.mkdirSync(path.join(origin, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(origin, file), `${n}\n`);
      git(origin, 'add', '.'); git(origin, 'commit', '-qm', `pr${n}`);
      shas[n] = git(origin, 'rev-parse', 'HEAD');
      git(origin, 'update-ref', `refs/pull/${n}/head`, shas[n]);
    });
    git(origin, 'checkout', '-q', 'main');
    git(dir, 'clone', '-q', origin, work);
    git(work, 'config', 'user.name', 't'); git(work, 'config', 'user.email', 't@t');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Every PR carries owner-exception, so only the tests half decides.
  const runScript = (script, args, { event = {}, pulls = [], runs = [], statuses = {}, on = 'on', one = runs[0], env = {} } = {}) => {
    const bin = path.join(dir, 'bin');
    fs.rmSync(bin, { recursive: true, force: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'data.json'), JSON.stringify({ pulls, runs, statuses, one }));
    fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
      const fs = require('fs'); const args = process.argv.slice(2); const a = args.join(' '); const d = JSON.parse(fs.readFileSync(__dirname + '/data.json'));
      const none = { nodes: [], pageInfo: { hasPreviousPage: false, hasNextPage: false } };
      if (a.includes('POST') || a.includes('DELETE')) { fs.appendFileSync(__dirname + '/sent', a + '\\n'); if (!a.includes('/dispatches')) console.log('{}'); process.exit(0); }
      if (/actions\\/runs\\/\\d+$/.test(a)) { console.log(JSON.stringify(d.one)); process.exit(0); }
      const bySha = (sha) => d.pulls.find((p) => p.head.sha === sha || (p.commits || []).includes(sha));
      const page = () => { const p = d.pulls.find((x) => a.endsWith('pr=' + x.number)); return [{ data: { repository: { pullRequest: { number: p.number, state: 'OPEN', baseRefName: 'main', headRefOid: p.head.sha,
        labels: { nodes: [{ name: 'owner-exception' }] }, early: none, comments: none, reviews: none, reviewThreads: none } } } }]; };
      const runs = () => { const sha = a.match(/head_sha=(\\w+)/); const by = a.match(/event=(\\w+)/)[1]; return { workflow_runs: d.runs.filter((r) => r.event === by && (!sha || r.head_sha === sha[1])) }; };
      const out = a.includes('pullRequests(') ? { data: { repository: { pullRequests: { nodes: [] } } } } : a.includes('graphql') ? page()
        : a.includes('/runs?') ? runs() : a.includes('matching-refs') ? [] : a.includes('/statuses?') ? d.statuses[a.match(/commits\\/(\\w+)/)[1]] || []
        : a.includes('/commits/') ? [bySha(a.match(/commits\\/(\\w+)/)[1])].filter(Boolean) : a.includes('/pulls?') ? d.pulls : d.pulls.find((p) => a.endsWith('/pulls/' + p.number));
      console.log(JSON.stringify(out));`, { mode: 0o755 });
    const eventFile = path.join(dir, 'event.json');
    fs.writeFileSync(eventFile, JSON.stringify({ repository: { default_branch: 'main' }, ...event }));
    const [cmd, params] = script === 'bash' ? ['bash', ['-e', '-c', ...args]] : [process.execPath, [path.join(ROOT, script), ...args]];
    execFileSync(cmd, params, { cwd: work, stdio: 'pipe', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: REPO, RUNNER_TEMP: dir, GITHUB_EVENT_PATH: eventFile, MERGE_BATCH: on, ...env } });
    const sent = path.join(bin, 'sent');
    return fs.existsSync(sent) ? fs.readFileSync(sent, 'utf8').trim().split('\n') : [];
  };
  const branches = () => git(work, 'ls-remote', 'origin', 'refs/heads/merge-batch/*').split('\n').filter(Boolean).map((l) => l.split('\t'));
  const label = { workflow_run: { id: 9, event: 'pull_request', status: 'completed', conclusion: 'skipped', head_sha: 'f'.repeat(40) } };

  test('a tick starts one run for the waiting PRs, and leaves out a workflow change, a fork and a tests-alone PR', () => {
    const pulls = [pull(1), pull(2), pull(3), pull(4, { head: { sha: shas[4], repo: { full_name: 'x/r' } } })];
    const sent = runScript('scripts/merge-batch', ['--tick'], { event: label, pulls });
    const [[tip, ref]] = branches();
    expect(branches()).toHaveLength(1);
    expect(ref).toMatch(/^refs\/heads\/merge-batch\/\d{8}-\d{6}-1-2$/);
    expect(sent.filter((l) => l.includes('/dispatches'))).toHaveLength(1);
    for (const n of [1, 2]) expect(sent.join('\n')).toMatch(new RegExp(`statuses/${shas[n]} -f state=pending .*In batch ${tip}`));
    expect(sent.join('\n')).toMatch(new RegExp(`statuses/${shas[3]} .*Add the tests-alone label`));
    expect(sent.join('\n')).not.toContain(shas[4]);
    expect(runScript('scripts/merge-batch', ['--tick'], { event: label, pulls: [pull(4, { labels: [{ name: 'tests-alone' }] })] })).toEqual([]);
  });

  test('off means off: no batch', () => {
    expect(runScript('scripts/merge-batch', ['--tick'], { event: label, pulls: [pull(1)], on: '' })).toEqual([]);
    expect(branches()).toEqual([]);
  });

  test('a trial starts the run and touches no PR', () => {
    const sent = runScript('scripts/merge-batch', ['--trial', '1,2'], { pulls: [pull(1), pull(2)], on: '' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('/dispatches');
  });

  describe('when a batch of two ends', () => {
    const ended = (conclusion) => {
      const pulls = [pull(1), pull(2)];
      runScript('scripts/merge-batch', ['--trial', '1,2'], { pulls });
      const [[tip, ref]] = branches();
      const run = { id: 5, run_number: 5, run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion, head_sha: tip, head_branch: ref.replace('refs/heads/', ''), created_at: stamp, updated_at: stamp };
      const named = [{ context: CONTEXT, description: `In batch ${tip}.`, created_at: stamp }];
      // The list still shows the run as going: only the event knows it ended.
      return { event: { workflow_run: run }, pulls, statuses: { [shas[1]]: named, [shas[2]]: named }, runs: [{ ...run, status: 'in_progress', conclusion: null }] };
    };
    const stamps = (sent) => sent.map((l) => l.match(/statuses\/(\w+) -f state=(\w+)/).slice(1));

    test('green stamps both', () => {
      expect(stamps(runScript('scripts/merge-ready', ['--post'], ended('success')))).toEqual([[shas[1], 'success'], [shas[2], 'success']]);
    });
    test('green also counts for a PR that git merged main into since', () => {
      const facts = ended('success');
      git(work, 'fetch', '-q', 'origin', shas[1]);
      const origin = path.join(dir, 'origin');
      git(origin, 'commit', '-q', '--allow-empty', '-m', 'main moved');
      git(origin, 'checkout', '-q', 'pr1');
      git(origin, 'merge', '-q', '--no-edit', 'main');
      const later = git(origin, 'rev-parse', 'HEAD');
      git(origin, 'update-ref', 'refs/pull/1/head', later);
      git(origin, 'checkout', '-q', 'main');
      git(work, 'fetch', '-q', 'origin', 'main:refs/remotes/origin/main');
      const moved = { ...facts.pulls[0], head: { ...facts.pulls[0].head, sha: later }, commits: [shas[1]] };
      expect(stamps(runScript('scripts/merge-ready', ['--post'], { ...facts, pulls: [moved, facts.pulls[1]] }))).toEqual([[later, 'success'], [shas[2], 'success']]);
    });
    test('red: the real workflow step starts the retests, though its own event names no run and the list still says running', () => {
      const { event, ...facts } = ended('failure');
      const step = yaml.load(read('merge-batch.yml')).jobs.batch.steps.at(-1).run.replace(/node scripts/g, `node ${ROOT}/scripts`);
      runScript('bash', [step], { ...facts, one: event.workflow_run, env: { ENDED: '5', PRS: '' } });
      expect(branches().map(([, ref]) => ref.replace(/.*\d{8}-\d{6}-/, '')).sort()).toEqual(['1', '1-2', '2']);
    });
    test('its last job names the run, and that becomes the event the stamps read', () => {
      const facts = ended('success');
      const run = facts.event.workflow_run;
      runScript('scripts/merge-batch', ['--ended', '5'], { ...facts, runs: [run] });
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'ended.json'), 'utf8')).workflow_run).toEqual(run);
      expect(() => runScript('scripts/merge-batch', ['--ended', '5'], { runs: [{ ...run, event: 'pull_request' }] })).toThrow(/not a finished batch/);
    });
    test('green stamps nobody while batches are off', () => {
      expect(runScript('scripts/merge-ready', ['--post'], { ...ended('success'), on: '' })).toEqual([]);
    });
    test('red stamps nobody and tests each alone', () => {
      const facts = ended('failure');
      expect(stamps(runScript('scripts/merge-ready', ['--post'], facts))).toEqual([[shas[1], 'pending'], [shas[2], 'pending']]);
      runScript('scripts/merge-batch', ['--tick'], facts);
      expect(branches().map(([, ref]) => ref.replace(/.*\d{8}-\d{6}-/, '')).sort()).toEqual(['1', '1-2', '2']);
    });
  });
});

describe('workflows', () => {
  const { jobs } = yaml.load(read('tests.yml'));
  const holds = (condition, { event = 'pull_request', on = 'on', labels = [], from = 'o/r', scope = 'skipped' } = {}) => {
    const js = condition.replace(/^\$\{\{|\}\}$/g, '').replace(/labels\.\*\.name/g, 'labels').replace(/!contains\(needs\.\*\.result, '\w+'\)/g, 'true').replace(/always\(\)/g, 'true');
    const github = { event_name: event, repository: 'o/r', event: { pull_request: { labels, head: { repo: { full_name: from } } } } };
    const needs = { scope: { result: scope, outputs: { client: 'full' } } };
    return Boolean(new Function('github', 'vars', 'needs', 'contains', 'cancelled', `return ${js}`)(github, { MERGE_BATCH: on }, needs, (l, x) => l.includes(x), () => false));
  };

  test.each(Object.keys(jobs))('while batches are on, a PR\'s own run skips %s', (name) => {
    expect(holds(jobs[name].if)).toBe(false);
  });
  test.each(['scope', 'gates'])('%s still runs for a batch, main, a fork, tests-alone, and while batches are off', (name) => {
    for (const change of [{ event: 'workflow_dispatch' }, { event: 'push' }, { from: 'x/r' }, { labels: ['tests-alone'] }, { on: '' }]) {
      expect(holds(jobs[name].if, change)).toBe(true);
    }
  });

  test('the batch job runs code from main only, and can be tried while batches are off', () => {
    const workflow = read('merge-batch.yml');
    expect(Object.keys(yaml.load(workflow).on || yaml.load(workflow)[true])).toEqual(['workflow_run', 'workflow_dispatch']);
    expect(workflow).toContain('ref: ${{ github.event.repository.default_branch }}');
    expect(workflow).toContain("(vars.MERGE_BATCH == 'on' && github.event.workflow_run.event == 'pull_request')");
    expect(workflow).not.toMatch(/run:.*\$\{\{/);
  });

  // GitHub sends no event when a run that a workflow started ends, so without this job every batch would stall.
  test('a batch reports its own end, red or green, and that job runs nothing from the batch', () => {
    const { inputs } = (yaml.load(read('merge-batch.yml')).on || yaml.load(read('merge-batch.yml'))[true]).workflow_dispatch;
    const job = jobs['batch-ended'];
    expect(job.if).toContain('always()');
    expect(job.steps).toHaveLength(1);
    expect(job.steps[0].run).toMatch(/^gh workflow run merge-batch\.yml .*--ref main -f ended="\$GITHUB_RUN_ID"$/);
    expect(Object.keys(inputs)).toEqual(['prs', 'ended']);
  });
});
