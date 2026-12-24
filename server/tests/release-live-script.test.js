const { quietWindow, release } = require('../../scripts/release-live');

const at = (iso) => new Date(iso);
const OPEN = at('2026-12-24T15:21:00Z');

const PASSED = { id: 1, head_sha: 'new', status: 'completed', conclusion: 'success' };

// `history` is main, oldest first; `runs` are its `tests` runs, newest first; `jobs` are the jobs of an unfinished run.
function github({ main = 'new', live = 'old', runs = [PASSED], jobs = [], history = ['old', 'mid', 'new'], patchStatus = 200 } = {}) {
  const calls = [];
  const reply = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  const ref = (sha) => (sha ? reply(200, { object: { sha } }) : reply(404, {}));
  const compare = ([from, to]) => {
    const step = history.indexOf(to) - history.indexOf(from);
    if (step === 0) return 'identical';
    return step > 0 ? 'ahead' : 'behind';
  };
  const get = (route) => {
    if (route === 'git/ref/heads/main') return ref(main);
    if (route === 'git/ref/heads/live') return ref(live);
    if (route.startsWith('actions/workflows/tests.yml/runs?branch=main&event=push&')) return reply(200, { workflow_runs: runs });
    if (route.startsWith('actions/runs/')) return reply(200, { jobs });
    if (route.startsWith('compare/')) return reply(200, { status: compare(route.slice('compare/'.length).split('...')) });
    throw new Error(`unexpected GET ${route}`);
  };
  const fetchImpl = async (url, { method, body }) => {
    const route = url.split('/repos/o/r/')[1];
    calls.push([method, route, body && JSON.parse(body)]);
    return method === 'GET' ? get(route) : reply(patchStatus, {});
  };
  return { fetchImpl, writes: () => calls.filter(([method]) => method !== 'GET') };
}
const run = (gh, extra = {}) => release({ repo: 'o/r', token: 't', now: OPEN, log: () => {}, fetchImpl: gh.fetchImpl, ...extra });

describe('release-live', () => {
  test.each([
    ['2026-12-24T08:49:00Z', false], // 3:49 AM EST
    ['2026-12-24T08:50:00Z', true],
    ['2026-12-24T09:19:00Z', true],
    ['2026-12-24T09:20:00Z', false],
    ['2026-07-02T08:00:00Z', true], // 4:00 AM EDT
    ['2026-12-28T11:40:00Z', true], // Monday 6:40 AM
    ['2026-12-28T12:15:00Z', false],
    ['2026-12-29T11:45:00Z', false], // Tuesday
  ])('quiet window at %s is %s', (iso, quiet) => {
    expect(Boolean(quietWindow(at(iso)))).toBe(quiet);
  });

  test('moves live to a tested main without force', async () => {
    const gh = github();
    await expect(run(gh)).resolves.toBe('released');
    expect(gh.writes()).toEqual([['PATCH', 'git/refs/heads/live', { sha: 'new', force: false }]]);
  });

  test('creates live the first time', async () => {
    const gh = github({ live: null });
    await run(gh);
    expect(gh.writes()).toEqual([['POST', 'git/refs', { ref: 'refs/heads/live', sha: 'new' }]]);
  });

  test('writes nothing when live is current', async () => {
    const gh = github({ live: 'new' });
    await expect(run(gh)).resolves.toBe('current');
    expect(gh.writes()).toEqual([]);
  });

  test('waits in a quiet window unless urgent', async () => {
    const now = at('2026-12-24T09:00:00Z');
    const gh = github();
    await expect(run(gh, { now })).resolves.toBe('waiting');
    expect(gh.writes()).toEqual([]);
    await expect(run(gh, { now, urgent: true })).resolves.toBe('released');
  });

  test('fails loudly when live cannot move forward', async () => {
    await expect(run(github({ patchStatus: 422 }))).rejects.toThrow('422');
  });

  test('stops at the newest commit whose tests passed', async () => {
    const gh = github({
      runs: [
        { id: 3, head_sha: 'new', status: 'completed', conclusion: 'cancelled' },
        { id: 2, head_sha: 'mid', status: 'completed', conclusion: 'success' },
      ],
    });
    await expect(run(gh)).resolves.toBe('released');
    expect(gh.writes()).toEqual([['PATCH', 'git/refs/heads/live', { sha: 'mid', force: false }]]);
  });

  test.each(['failure', 'cancelled', 'timed_out', 'skipped'])('a %s run releases nothing, unless urgent', async (conclusion) => {
    const gh = github({ runs: [{ ...PASSED, conclusion }] });
    await expect(run(gh)).resolves.toBe('untested');
    expect(gh.writes()).toEqual([]);
    await expect(run(gh, { urgent: true })).resolves.toBe('released');
    expect(gh.writes()).toEqual([['PATCH', 'git/refs/heads/live', { sha: 'new', force: false }]]);
  });

  test.each([['the newest tested commit', 'mid'], ['a newer commit, after an urgent release', 'new']])('never moves back when live is at %s', async (_, live) => {
    const gh = github({
      main: 'newest', live, history: ['old', 'mid', 'new', 'newest'], runs: [{ ...PASSED, head_sha: 'mid' }],
    });
    await expect(run(gh)).resolves.toBe('untested');
    expect(gh.writes()).toEqual([]);
  });

  const done = (name, conclusion = 'success') => ({ name, status: 'completed', conclusion });
  const spacing = { name: 'space-main-runs', status: 'waiting', conclusion: null };
  test.each([
    ['released', 'only the spacing wait is left', [done('gates'), done('client-parity', 'skipped'), spacing]],
    ['untested', 'a later job is not listed yet', [done('scope'), done('gates')]],
    ['untested', 'a job still runs', [done('gates'), { name: 'server', status: 'in_progress', conclusion: null }]],
    ['untested', 'a job is being run again', [{ name: 'server', status: 'queued', conclusion: null }, spacing]],
    ['untested', 'a job failed', [done('gates', 'failure'), done('space-main-runs', 'skipped')]],
  ])('unfinished run: %s when %s', async (outcome, _, jobs) => {
    const gh = github({ jobs, runs: [{ ...PASSED, status: 'waiting', conclusion: null }] });
    await expect(run(gh)).resolves.toBe(outcome);
    expect(gh.writes()).toHaveLength(outcome === 'released' ? 1 : 0);
  });
});
