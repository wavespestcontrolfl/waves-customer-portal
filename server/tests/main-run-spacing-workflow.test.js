const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const { jobs, concurrency } = yaml.load(
  fs.readFileSync(path.join(__dirname, '../../.github/workflows/tests.yml'), 'utf8'),
);
const spacing = jobs['space-main-runs'];

describe('spacing between full test runs on main', () => {
  test('waits for every other job, so a red job is never missed', () => {
    const others = Object.keys(jobs).filter((name) => !['space-main-runs', 'batch-ended'].includes(name));
    expect([...spacing.needs].sort()).toEqual(others.sort());
    expect([...jobs['batch-ended'].needs].sort()).toEqual(others.sort());
  });

  test('holds main pushes only, and never after a red run', () => {
    expect(spacing.if).toContain("github.event_name == 'push'");
    expect(spacing.if).toContain("!contains(needs.*.result, 'failure')");
    expect(spacing.if).toContain("!contains(needs.*.result, 'cancelled')");
  });

  test('no test job waits on it, and a merge never cancels a main run', () => {
    for (const job of Object.values(jobs)) expect([].concat(job.needs || [])).not.toContain('space-main-runs');
    expect(concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}");
  });
});
