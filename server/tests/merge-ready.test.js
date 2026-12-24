// The merge lock: GitHub refuses a portal merge unless `ready to merge` is green (owner 2026-12-23).
// Too loose and an unreviewed change goes live; too strict and nothing merges.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const { decide } = require('../../scripts/merge-ready/decide');
const { testedCommit } = require('../../scripts/merge-ready/carry-over');
const config = require('../../scripts/merge-ready/config');

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const codex = { __typename: 'Bot', login: 'chatgpt-codex-connector' };
const session = { __typename: 'User', login: 'wavespestcontrolfl' };
const at = (minute) => `2026-12-23T12:${String(minute).padStart(2, '0')}:00Z`;

const request = (minute) => ({ createdAt: at(minute), author: session, body: '@codex review' });
const clean = (sha, minute, author = codex) => ({
  createdAt: at(minute), author, body: `Codex Review: Didn't find any major issues.\n\n**Reviewed commit:** \`${sha.slice(0, 10)}\``,
});
const limit = (minute) => ({ createdAt: at(minute), author: codex, body: 'You have reached your Codex usage limits' });
const summary = (sha, minute, record) => ({
  createdAt: at(1), lastEditedAt: at(minute), author: codex,
  body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: sha, ...record } })} -->`,
});
const review = (sha, minute, notes) => ({ submittedAt: at(minute), commit: { oid: sha }, comments: { totalCount: notes }, author: codex });
const note = (sha, minute, severity, extra = {}) => ({
  isResolved: false, isOutdated: false, path: 'server/a.js', ...extra,
  comments: { nodes: [{ createdAt: at(minute), body: severity ? `![P${severity} Badge](x) Broken` : 'Broken', author: codex, originalCommit: { oid: sha } }] },
});
const pull = ({ head = HEAD, comments = [], reviews = [], threads = [], labels = [], moreReviews = false } = {}) => ({
  number: 1, headRefOid: head, labels: { nodes: labels.map((name) => ({ name })) },
  comments: { nodes: comments }, reviews: { pageInfo: { hasPreviousPage: moreReviews }, nodes: reviews },
  reviewThreads: { nodes: threads },
});
const tests = (conclusion, n = 1, status = 'completed', minute = 10) => ({ id: n, run_number: n, status, conclusion, created_at: at(minute), updated_at: at(minute + 15), run_attempt: 1 });
const green = [tests('success')];
const noGit = Object.assign(() => { throw new Error('git was not needed'); }, { base: 'main', try: () => null });
const answer = (pr, runs = green, git = noGit) => { const { state, code } = decide({ pr: pull(pr), runs, git }); return `${state} ${code}`; };
const passed = { comments: [request(1), clean(HEAD, 5)] };

describe('tests half', () => {
  test.each([
    ['green', green, 'success CLEAN'],
    ['never ran', [], 'pending TESTS_MISSING'],
    ['only a skipped run', [tests('skipped')], 'pending TESTS_MISSING'],
    ['still running', [tests('success'), tests(null, 2, 'in_progress')], 'pending TESTS_RUNNING'],
    ['red', [tests('failure')], 'failure TESTS_RED'],
    ['timed out', [tests('timed_out')], 'failure TESTS_RED'],
    ['a newer red run beats an older green one', [tests('failure', 2), tests('success', 1)], 'failure TESTS_RED'],
    ['a newer green run beats an older red one', [tests('failure', 1), tests('success', 2)], 'success CLEAN'],
    ['a failed re-run of the older run beats the newer green one', [{ ...tests('failure', 1), run_started_at: at(40) }, tests('success', 2)], 'failure TESTS_RED'],
    ['cancelled', [tests('cancelled')], 'failure TESTS_CANCELLED'],
    ['a cancelled twin does not hide the run that passed', [tests('success', 1), tests('cancelled', 2)], 'success CLEAN'],
    ['a later cancelled run does count', [tests('success', 1), tests('cancelled', 2, 'completed', 30)], 'failure TESTS_CANCELLED'],
    ['a cancelled twin does not hide the run that failed', [tests('failure', 1), tests('cancelled', 2)], 'failure TESTS_RED'],
  ])('%s', (_name, runs, want) => expect(answer(passed, runs)).toBe(want));
});

describe('Codex half', () => {
  test.each([
    ['never asked', {}, 'pending NEEDS_TAG'],
    ['asked, no answer yet', { comments: [request(1)] }, 'pending PENDING'],
    ['usage limit', { comments: [request(1), limit(2)] }, 'pending LIMITED'],
    ['asked again after a pass on an older commit', { comments: [clean(OLD, 2), request(3)] }, 'pending PENDING'],
    ['open note on this commit', { reviews: [review(HEAD, 5, 1)], threads: [note(HEAD, 5, 2)] }, 'failure FINDINGS'],
    ['notes still arriving', { reviews: [review(HEAD, 5, 2)], threads: [note(HEAD, 5, 2)] }, 'pending DELIVERING'],
    ['a note that came after the pass', { ...passed, reviews: [review(HEAD, 9, 1)], threads: [note(HEAD, 9, 1)] }, 'failure FINDINGS'],
    ['a review after the pass, its notes still arriving', { ...passed, reviews: [review(HEAD, 9, 1)] }, 'pending DELIVERING'],
    ['a review after the pass, its note resolved but not re-reviewed', { ...passed, reviews: [review(HEAD, 9, 1)], threads: [note(HEAD, 9, 1, { isResolved: true })] }, 'failure FINDINGS'],
    ['an older note nobody resolved, then a pass', { ...passed, threads: [note(OLD, 2, 1)] }, 'success CLEAN'],
    ['the summary records a pass', { comments: [summary(HEAD, 10, { status: 'completed', has_any_findings: false })] }, 'success CLEAN'],
    ['the summary records findings', { comments: [request(1), summary(HEAD, 10, { status: 'completed', has_any_findings: true })] }, 'pending PENDING'],
    ['the summary records a pass on no commit', { comments: [request(1), summary('', 10, { status: 'completed', has_any_findings: false })] }, 'pending PENDING'],
    ['the summary says still running', { comments: [request(1), summary(HEAD, 10, { status: 'running', has_any_findings: false })] }, 'pending PENDING'],
    ['a pass that names no commit', { comments: [request(1), { ...clean(HEAD, 5), body: "Codex Review: Didn't find any major issues." }] }, 'pending PENDING'],
    ['a person posing as Codex', { comments: [request(1), clean(HEAD, 5, { __typename: 'User', login: codex.login })] }, 'pending PENDING'],
  ])('%s', (_name, pr, want) => expect(answer(pr)).toBe(want));
});

describe('owner exception', () => {
  const labels = [config.exceptionLabel];
  test('skips the review', () => expect(answer({ labels })).toBe('success OWNER_EXCEPTION'));
  test('never skips the tests', () => expect(answer({ labels }, [tests('failure')])).toBe('failure TESTS_RED'));
  test('another label does nothing', () => expect(answer({ labels: ['run-ci'] })).toBe('pending NEEDS_TAG'));
});

describe('a new commit after the pass', () => {
  let dir;
  let git;
  let base;
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
  const commit = (file, text) => { write(file, text); git('add', '-A'); git('commit', '-qm', file); return git('rev-parse', 'HEAD').trim(); };
  const lines = (n, word = 'x') => Array.from({ length: n }, (_, i) => `${word}${i}`).join('\n') + '\n';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-ready-'));
    git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: 'pipe' });
    git.try = (...args) => { try { return git(...args); } catch { return null; } };
    git.base = 'main';
    git('init', '-q', '-b', 'main');
    base = commit('server/a.js', lines(5));
    commit('server/tests/a.test.js', 'test("a", () => {});\n');
    git('checkout', '-qb', 'work');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const after = (reviewed, head, pr = {}) => answer({ head, comments: [request(1), clean(reviewed, 5)], ...pr }, green, git);
  const mainMoves = (file) => { git('checkout', '-q', 'main'); commit(file, lines(3, 'main')); git('checkout', '-q', 'work'); };

  test('an automatic merge of main keeps the pass, at any size', () => {
    const reviewed = commit('server/b.js', lines(900));
    mainMoves('server/c.js');
    git('merge', '-q', '--no-edit', 'main');
    expect(after(reviewed, git('rev-parse', 'HEAD').trim())).toBe('success CLEAN_EQUIV');
  });

  describe('full tests on an earlier commit', () => {
    const mergeMain = (file) => { mainMoves(file); git('merge', '-q', '--no-edit', 'main'); return git('rev-parse', 'HEAD').trim(); };
    const tested = (head, runs) => {
      const found = testedCommit({ git, head, base: 'main', runsOf: (sha) => runs[sha] || [] });
      return `${found.carried ? 'carried' : 'own'} ${found.runs.map((r) => r.conclusion || r.status).join(' ') || 'none'}`;
    };

    test('count after one or more automatic merges of main', () => {
      const sha = commit('server/b.js', lines(3));
      expect(tested(mergeMain('server/c.js'), { [sha]: green })).toBe('carried success');
      expect(tested(mergeMain('server/d.js'), { [sha]: green })).toBe('carried success');
    });

    test('never outrank a run on the final commit, and a red one carries as red', () => {
      const sha = commit('server/b.js', lines(3));
      const head = mergeMain('server/c.js');
      expect(tested(head, { [sha]: green, [head]: [tests(null, 2, 'queued')] })).toBe('own queued');
      expect(tested(head, { [sha]: green, [head]: [tests('failure', 2)] })).toBe('own failure');
      expect(tested(head, { [sha]: green, [head]: [tests('skipped', 2)] })).toBe('carried success');
      expect(tested(head, { [sha]: [tests('failure')] })).toBe('carried failure');
    });

    test('do not count after a new commit, a merge edited by hand or a merge of another branch', () => {
      const sha = commit('server/b.js', lines(3));
      expect(tested(commit('server/b.js', lines(4)), { [sha]: green })).toBe('own none');
      const again = git('rev-parse', 'HEAD').trim();
      mainMoves('server/c.js');
      git('merge', '-q', '--no-commit', '--no-ff', 'main');
      expect(tested(commit('server/b.js', lines(4, 'sneaky')), { [again]: green })).toBe('own none');
      const third = git('rev-parse', 'HEAD').trim();
      git('checkout', '-qb', 'other', base);
      commit('server/e.js', lines(3));
      git('checkout', '-q', 'work');
      git('merge', '-q', '--no-edit', 'other');
      expect(tested(git('rev-parse', 'HEAD').trim(), { [third]: green })).toBe('own none');
    });
  });

  test('an automatic merge does not revive a pass that a later review took back', () => {
    const reviewed = commit('server/b.js', lines(900));
    mainMoves('server/c.js');
    git('merge', '-q', '--no-edit', 'main');
    const later = { reviews: [review(reviewed, 9, 1)], threads: [note(reviewed, 9, 1, { isResolved: true })] };
    expect(after(reviewed, git('rev-parse', 'HEAD').trim(), later)).toBe('failure STALE');
  });

  test('a merge edited by hand does not', () => {
    const reviewed = commit('server/b.js', lines(3));
    mainMoves('server/c.js');
    git('merge', '-q', '--no-commit', '--no-ff', 'main');
    expect(after(reviewed, commit('server/b.js', lines(3, 'sneaky')))).toBe('failure STALE');
  });

  test('a merge of another branch does not', () => {
    const reviewed = commit('server/b.js', lines(3));
    git('checkout', '-qb', 'other', base);
    commit('server/d.js', lines(3));
    git('checkout', '-q', 'work');
    git('merge', '-q', '--no-edit', 'other');
    expect(after(reviewed, git('rev-parse', 'HEAD').trim())).toBe('failure STALE');
  });

  test('a rewritten history does not', () => {
    const reviewed = commit('server/b.js', lines(3));
    git('reset', '-q', '--hard', 'main');
    expect(after(reviewed, commit('server/b.js', lines(4)))).toBe('failure STALE');
  });

  test.each([
    ['40 lines', 'server/e.js', lines(40), 'success TAIL_OK'],
    ['41 lines', 'server/e.js', lines(41), 'failure STALE'],
    ['a long test', 'server/tests/e.test.js', lines(300), 'success TAIL_OK'],
    ['a skipped test', 'server/tests/e.test.js', 'test.skip("e", () => {});\n', 'failure STALE'],
    ['a money file', 'server/services/invoice-total.js', 'x\n', 'failure STALE'],
    ['a migration', 'server/models/migrations/2026_x.js', 'x\n', 'failure STALE'],
    ['a workflow', '.github/workflows/x.yml', 'x\n', 'failure STALE'],
    ['the lock itself', 'scripts/merge-ready/config.js', 'x\n', 'failure STALE'],
    ['a gate line', 'server/e.js', 'const on = process.env.GATE_NEW;\n', 'failure STALE'],
  ])('small fix: %s', (_name, file, text, want) => {
    const reviewed = commit('server/b.js', lines(3));
    expect(after(reviewed, commit(file, text))).toBe(want);
  });

  test('a small fix that deletes a test is refused', () => {
    const reviewed = commit('server/b.js', lines(3));
    git('rm', '-q', 'server/tests/a.test.js');
    git('commit', '-qm', 'drop');
    expect(after(reviewed, git('rev-parse', 'HEAD').trim())).toBe('failure STALE');
  });

  test('a small fix needs a last round with no P0, P1 or unreadable note, all resolved, and the full review list', () => {
    const reviewed = commit('server/b.js', lines(3));
    const head = commit('server/b.js', lines(4));
    const round = (severity, extra = {}, more = {}) => after(reviewed, head, {
      comments: [request(1)], reviews: [review(reviewed, 5, 1)], threads: [note(reviewed, 5, severity, { isResolved: true, ...extra })], ...more,
    });
    expect(round(2)).toBe('success TAIL_OK');
    expect(round(1)).toBe('failure STALE');
    expect(round(null)).toBe('failure STALE');
    expect(round(2, { isResolved: false, isOutdated: true })).toBe('failure STALE');
    // Codex withdrew its P1: it passed the same commit afterwards.
    expect(round(1, {}, { comments: [request(1), clean(reviewed, 9)] })).toBe('success TAIL_OK');
    expect(round(2, {}, { moreReviews: true })).toBe('failure STALE');
  });

  test('a large change needs two passes in a row before a small fix', () => {
    const first = commit('server/b.js', lines(500));
    const second = commit('server/b.js', lines(501));
    const head = commit('server/b.js', lines(502));
    expect(after(second, head)).toBe('failure STALE');
    expect(after(second, head, { reviews: [review(first, 3, 0)] })).toBe('success TAIL_OK');
    expect(after(second, head, { comments: [clean(first, 3), clean(second, 5)] })).toBe('success TAIL_OK');
  });
});

describe('posting', () => {
  // The real script against a stand-in `gh`: what does it stamp, and on which commit?
  // `others`: open PRs this event is not about, with green tests that ended at minute 25. `stamps`: what their commit has,
  // newest first. `meanwhile`: the stamps other checks post in the same moment as this one.
  const post = ({ event, pulls, comments = [], early = [], runs = green, others = [] }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-ready-post-'));
    const file = (name, text, mode) => { fs.writeFileSync(path.join(dir, name), text, { mode }); return path.join(dir, name); };
    const threads = { pageInfo: { hasNextPage: false }, nodes: [] };
    const withIds = (list, word) => ({ nodes: list.map((c, i) => ({ id: `${word}${i}`, ...c })) });
    const page = { ...pull(), comments: withIds(comments, 'late'), early: withIds(early, 'early'), state: 'OPEN', baseRefName: 'main', reviewThreads: threads };
    const reply = (pullRequest) => [{ data: { repository: { pullRequest } } }];
    const listed = others.map(({ sha, mergedFrom, stamps = [] }) => ({ headRefOid: sha, commits: { nodes: [{ commit: { parents: { nodes: (mergedFrom ? [mergedFrom, OLD] : [OLD]).map((oid) => ({ oid })) }, status: stamps[0] ? { context: { state: stamps[0].state.toUpperCase() } } : null } }] } }));
    const pageOf = (sha, said) => { const p = pull({ head: sha, ...said }); return reply({ ...p, early: { nodes: [] }, comments: withIds(p.comments.nodes, 'other'), reviewThreads: { ...threads, ...p.reviewThreads } }); };
    file('data.json', JSON.stringify({
      pulls, runs, page: reply(page), open: { data: { repository: { pullRequests: { nodes: listed } } } },
      others: others.map((o) => ({ runs: green, ...o, pull: { number: o.number, state: 'open', base: { ref: 'main' }, head: { sha: o.sha } }, page: pageOf(o.sha, o.said) })),
    }));
    file('gh', `#!/usr/bin/env node
      const fs = require('fs'); const a = process.argv.slice(2).join(' '); const d = JSON.parse(fs.readFileSync(__dirname + '/data.json'));
      const other = d.others.find((o) => a.endsWith('pr=' + o.number) || a.includes(o.sha) || a.includes(o.mergedFrom));
      const stamped = other && fs.existsSync(__dirname + '/posted') && fs.readFileSync(__dirname + '/posted', 'utf8').split('\\n').find((l) => l.includes(other.sha));
      if (a.includes('/statuses/')) fs.appendFileSync(__dirname + '/posted', a + '\\n');
      const read = other ? { ...other, pulls: [other.pull] } : d;
      const mine = () => ({ id: 99, context: 'ready to merge', state: 'success', description: stamped.match(/description=(.*) -f context/)[1] });
      const out = a.includes('/statuses?') ? [...(stamped ? [mine(), ...(other.meanwhile || [])] : []), ...(other.stamps || [])]
        : a.includes('pullRequests(') ? d.open : a.includes('graphql') ? read.page
        : a.includes('status=success') ? { workflow_runs: d.others.map((o) => ({ head_sha: o.mergedFrom || o.sha })) }
        : a.includes('/runs?') ? { workflow_runs: other?.mergedFrom && a.includes(other.sha) ? [] : read.runs } : a.includes('/commits/') ? read.pulls : d.pulls[0];
      console.log(JSON.stringify(out));`, 0o755);
    file('merges', others.filter((o) => o.mergedFrom).map((o) => `${o.sha} ${o.mergedFrom} ${OLD}\n`).join(''));
    file('git', '#!/bin/sh\ncase "$*" in *--parents*) for sha; do :; done; grep "^$sha " "$(dirname "$0")/merges" && exit;; esac\necho main\n', 0o755);
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/merge-ready'), '--post'], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_EVENT_PATH: file('event.json', JSON.stringify({ repository: { default_branch: 'main' }, ...event })) }, stdio: 'pipe',
    });
    const posted = fs.existsSync(path.join(dir, 'posted')) ? fs.readFileSync(path.join(dir, 'posted'), 'utf8').trim() : '';
    fs.rmSync(dir, { recursive: true, force: true });
    return posted;
  };
  const open = (extra = {}) => ({ number: 1, state: 'open', base: { ref: 'main' }, head: { sha: HEAD }, ...extra });
  const finished = { ...tests('success'), head_sha: HEAD };

  test('a finished run that the list still shows as running counts as finished', () => {
    const posted = post({ event: { workflow_run: finished }, pulls: [open()], comments: passed.comments, runs: [tests(null, 1, 'in_progress')] });
    expect(posted).toMatch(new RegExp(`/statuses/${HEAD} -f state=success .*-f context=ready to merge`));
  });

  test('a run or a re-run that just started takes back the old green, even before the list shows it', () => {
    const started = { ...tests(null, 2, 'queued'), head_sha: HEAD };
    const rerun = { ...tests(null, 1, 'in_progress'), head_sha: HEAD, run_attempt: 2 };
    for (const run of [started, rerun]) {
      expect(post({ event: { workflow_run: run }, pulls: [open()], comments: passed.comments })).toMatch(/state=pending -f description=Full tests are still running/);
    }
  });

  test('a late "started" event does not undo a finished run', () => {
    const late = { ...tests(null, 1, 'queued'), head_sha: HEAD };
    expect(post({ event: { workflow_run: late }, pulls: [open()], comments: passed.comments })).toMatch(/state=success/);
  });

  test('a comment is checked too, and says why not', () => {
    expect(post({ event: { issue: { number: 1 } }, pulls: [open()] })).toMatch(/state=pending -f description=Codex has not reviewed/);
  });

  test('a pass recorded in the first comment of a long PR is found', () => {
    const early = [summary(HEAD, 10, { status: 'completed', has_any_findings: false })];
    expect(post({ event: { workflow_run: finished }, pulls: [open()], early })).toMatch(/state=success/);
  });

  describe('other PRs that wait for a machine', () => {
    const READY = 'c'.repeat(40);
    const own = { event: { issue: { number: 1 } }, pulls: [open()] }; // the PR this check is about has no review yet
    const ready = { number: 2, sha: READY, said: { comments: [request(1), clean(READY, 5)] } };
    const stamps = (others) => post({ ...own, others }).split('\n').map((l) => l.match(/statuses\/(\w)\w+ -f state=(\w+)/).slice(1).join(' '));
    const stamp = (state, minute) => ({ id: minute, context: 'ready to merge', state, description: 'Full tests are still running.', created_at: at(minute) });

    test.each([
      ['no stamp yet', []],
      ['a "no" from before its tests ended', [stamp('pending', 12)]],
    ])('are stamped too when both halves passed, after this PR has its own answer: %s', (_name, before) => {
      expect(stamps([{ ...ready, stamps: before }])).toEqual(['a pending', 'c success']);
    });

    test('are stamped too when main was merged in after their tests passed', () => {
      expect(stamps([{ ...ready, mergedFrom: 'd'.repeat(40) }])).toEqual(['a pending', 'c success']);
    });

    test.each([
      ['Codex has not passed it', { said: { comments: [request(1)] } }],
      ['a newer test run failed', { runs: [tests('success', 1), tests('failure', 2, 'completed', 12)] }],
      ['it has its stamp', { stamps: [stamp('success', 12)] }],
      ['its own check said no after its tests ended: a run started that the list does not show', { stamps: [stamp('pending', 26)] }],
    ])('are left alone when %s', (_why, change) => {
      expect(stamps([{ ...ready, ...change }])).toEqual(['a pending']);
    });

    const byAnother = { ...stamp('success', 27), description: "Codex and the full tests passed on this commit. Stamped by another PR's check." };
    test.each([
      ['a "no" is put back', [stamp('failure', 26)], ['c failure']],
      ['also when a third PR stamped after it', [byAnother, stamp('failure', 26)], ['c failure']],
      ['a "no" its own check already took back stays gone', [stamp('success', 27), stamp('failure', 26)], []],
    ])('when their own check answers in the same moment, %s', (_name, meanwhile, back) => {
      expect(stamps([{ ...ready, stamps: [stamp('pending', 12)], meanwhile }])).toEqual(['a pending', 'c success', ...back]);
    });
  });

  describe('a run on the commit before a merge of main', () => {
    const MERGED = 'c'.repeat(40);
    const said = { comments: [request(1), clean(MERGED, 5)] };
    const on = (run, change) => post({
      event: { workflow_run: { ...run, head_sha: OLD } }, pulls: [{ ...open(), number: 2, head: { sha: MERGED } }],
      others: [{ number: 2, sha: MERGED, mergedFrom: OLD, runs: green, said, stamps: [{ id: 1, context: 'ready to merge', state: 'success', description: 'x', created_at: at(59) }], ...change }],
    });

    test.each([
      ['a re-run that starts takes the stamp back', { ...tests(null, 1, 'in_progress'), run_attempt: 2 }, 'pending'],
      ['a re-run that fails turns it red', { ...tests('failure', 1), run_attempt: 2 }, 'failure'],
      ['a run that passes stamps it', { ...tests('success', 1), run_attempt: 2 }, 'success'],
    ])('%s', (_name, run, state) => expect(on(run)).toMatch(new RegExp(`^\\S.*/statuses/${MERGED} -f state=${state} [^\\n]*$`)));

    test('says nothing about a final commit with a run of its own', () => {
      const ownRun = { mergedFrom: undefined };
      expect(on({ ...tests('failure', 1), run_attempt: 2 }, ownRun)).toBe('');
    });
  });

  test('nothing is stamped for an older commit, a closed PR or a PR into another branch', () => {
    const event = { workflow_run: finished };
    for (const extra of [{ head: { sha: OLD } }, { state: 'closed' }, { base: { ref: 'other' } }]) expect(post({ event, pulls: [open(extra)] })).toBe('');
  });
});

describe('workflow', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/merge-ready.yml'), 'utf8');
  const testsYml = fs.readFileSync(path.join(ROOT, '.github/workflows', config.testsWorkflowFile), 'utf8');

  test('it runs only from main, where a PR cannot change it', () => {
    expect(workflow.match(/^on:\n([\s\S]+?)\n\n/m)[1].match(/^ {2}\w+/gm)).toEqual(['  issue_comment', '  workflow_run']);
    expect(workflow).toContain('ref: ${{ github.event.repository.default_branch }}');
    expect(workflow).not.toContain('pull_request.head');
  });

  test('a comment it ignores cannot push a waiting check out of the line', () => {
    expect(workflow).not.toMatch(/^concurrency:/m);
    expect(workflow).toMatch(/^ {4}concurrency:\n {6}group: merge-ready-/m);
    expect(workflow).toContain('cancel-in-progress: false');
  });

  test('a tests run asks for one check when it is requested and one when it ends; a re-run also when it starts', () => {
    const condition = workflow.match(/^ {4}if: >-\n((?: {6,}.+\n)+)/m)[1];
    const starts = (action, run, on = '') => new Function('github', 'startsWith', 'vars', `return Boolean(${condition})`)(
      { event_name: 'workflow_run', event: { action, issue: {}, workflow_run: { event: 'pull_request', conclusion: null, run_attempt: 1, ...run } } },
      (text, start) => String(text).startsWith(start),
      { MERGE_BATCH: on },
    );
    expect(starts('requested')).toBe(true);
    expect(starts('in_progress')).toBe(false);
    expect(starts('in_progress', { run_attempt: 2 })).toBe(true);
    expect(starts('completed', { conclusion: 'success' })).toBe(true);
    expect(starts('completed', { conclusion: 'failure', run_attempt: 2 })).toBe(true);
    expect(starts('completed', { conclusion: 'skipped' })).toBe(false);
    expect(starts('requested', { event: 'push' })).toBe(false);
    const batch = { event: 'workflow_dispatch', head_branch: 'merge-batch/20261224-101010-1-2' };
    expect(starts('completed', batch, 'on')).toBe(false); // merge-batch.yml stamps it
    expect(starts('in_progress', { ...batch, run_attempt: 2 }, 'on')).toBe(true);
    expect(starts('requested', batch, 'on')).toBe(false);
    expect(starts('in_progress', { ...batch, run_attempt: 2 })).toBe(false);
    expect(starts('completed', { ...batch, run_attempt: 2, head_branch: 'x' }, 'on')).toBe(false);
  });

  test('it follows the tests workflow by its real name', () => {
    const [, name] = testsYml.match(/^name: (.+)$/m);
    expect(workflow).toContain(`workflows: [${name}]`);
  });

  test('every refusal fits the 140 characters GitHub allows', () => {
    const source = fs.readFileSync(path.join(ROOT, 'scripts/merge-ready/decide.js'), 'utf8');
    for (const [, text] of source.matchAll(/'([A-Z][^'\n]{20,})'/g)) expect(text.length).toBeLessThanOrEqual(140);
  });
});
