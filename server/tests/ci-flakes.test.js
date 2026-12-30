const { failuresIn, onceOnMain, chanceJobs } = require('../../scripts/ci-flakes');

const stamp = (lines) => lines.map((line) => `2026-12-28T00:00:00.0000000Z ${line}`).join('\n');
const run = (id, fields = {}) => ({ id, head_sha: `sha${id}`, event: 'push', head_branch: 'main', conclusion: 'failure', created_at: `2026-12-0${id}T00:00:00Z`, ...fields });
const job = (name, conclusion) => ({ id: `${name}-${conclusion}`, name, conclusion });

describe('finding the tests that failed by chance', () => {
  test('reads the failed tests from a Jest log and a Vitest log', () => {
    expect(failuresIn(stamp(['FAIL tests/a.test.js', '  ● Console', '  ● group › adds', '', '    Expected: 1']))).toEqual([
      { file: 'tests/a.test.js', test: 'group › adds', error: 'Expected: 1' },
    ]);
    expect(failuresIn(stamp([' FAIL  src/b.test.jsx > opens', 'Error: gone']))).toEqual([{ file: 'src/b.test.jsx', test: 'opens', error: 'Error: gone' }]);
  });

  test('names the file when every test passed and work was still running after it ended', () => {
    const [found] = failuresIn(stamp(['ReferenceError: You are trying to `import` a file after the Jest environment has been torn down. From tests/c.test.js.', '##[error]Process completed with exit code 1.']));
    expect(found.file).toBe('tests/c.test.js');
  });

  test('a job that passed on another try of the same commit is chance; a failure on a branch alone is not', () => {
    const runs = [run(1, { event: 'pull_request', head_branch: 'x' }), run(2, { event: 'pull_request', head_branch: 'y' })];
    const jobs = new Map([[1, [job('server', 'failure'), job('server', 'success')]], [2, [job('server', 'failure')]]]);
    expect(chanceJobs(runs, jobs)).toEqual({ chance: [{ run: runs[0], job: jobs.get(1)[0] }], onMain: [] });
  });

  test('a red batch is chance when each PR commit in it passed in another batch, not when one of them failed alone too', () => {
    const batch = (id, conclusion) => run(id, { event: 'workflow_dispatch', head_branch: 'merge-batch/x', conclusion });
    const runs = [batch(1, 'failure'), batch(2, 'success'), batch(3, 'failure'), batch(4, 'failure'), batch(5, 'failure')];
    const jobs = new Map([[1, [job('server', 'failure')]], [3, [job('server', 'success'), job('client', 'failure')]], [4, [job('server', 'failure')]], [5, [job('server', 'failure')]]]);
    const inBatch = new Map([[1, ['a', 'b']], [2, ['a']], [3, ['b']], [4, ['a', 'c']], [5, ['c']]]);
    expect(chanceJobs(runs, jobs, inBatch).chance.map((entry) => entry.run.id)).toEqual([1]);
  });

  test('on main, a test that fails two runs in a row is a real break', () => {
    const row = (id, test) => ({ run: { id }, before: { id: id - 1 }, next: { id: id + 1 }, file: 'a', test });
    expect(onceOnMain([row(1, 'broken'), row(2, 'broken'), row(1, 'once'), { ...row(9, 'newest'), next: undefined }]).map((r) => `${r.run.id} ${r.test}`)).toEqual(['1 once']);
  });
});
