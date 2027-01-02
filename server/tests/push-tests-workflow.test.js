// The related tests moved from the pre-push hook to GitHub on 2026-12-21. If the job
// stopped running or stopped being strict, nothing would run them before Codex.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/push-tests.yml'), 'utf8');

test('the job runs the strict check on every branch push, one job, newest push only', () => {
  expect(workflow).toMatch(/^on:\n {2}push:\n {4}branches-ignore: \[main, 'dependabot\/\*\*'\]$/m);
  expect(workflow).toMatch(/^ {8}run: node scripts\/run-related-tests\.js --strict --base origin\/main --head HEAD$/m);
  expect(workflow).toMatch(/^ {2}cancel-in-progress: true$/m);
  expect(workflow.match(/runs-on:/g)).toHaveLength(1);
  expect(workflow).not.toMatch(/continue-on-error|matrix:/);
});

test('it also runs the rules no changed file leads to, even after a related test failed', () => {
  expect(workflow).toMatch(/^ {6}- name: Rules about the whole repo\n {8}if: \$\{\{ !cancelled\(\) && steps\.install\.outcome == 'success' \}\}$/m);
  for (const rule of ['check:portal-brand', 'check:domain-rules', 'check:ib-coverage', 'check:technician-routes', 'build-ib-admin-read-catalog.js --check',
    'build-ib-admin-write-catalog.js --check', 'build-claude-open-reads.js --check',
    'check-ai-fences.js --base origin/main --head HEAD', 'check-changed-complexity.js --base origin/main --head HEAD --strict']) {
    expect(workflow).toContain(rule);
  }
});

test('the server rules are found by what they do, not from a list, and a failed search fails the step', () => {
  const [, search] = workflow.match(/bash -c '(set -o pipefail\n[\s\S]+?) &&\n +npx jest .+ --runTestsByPath \$files'$/m);
  const run = (script) => execFileSync('bash', ['-c', `${script} && echo "$files"`], { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: 'pipe' });
  const found = run(search).split('\n');
  expect(() => run(search.replace('grep -lE', 'grep --no-such-option'))).toThrow();
  for (const name of ['admin-alert-tab-coverage', 'check-static-ratchets', 'ci-db-suites-reached', 'messaging-suppression-key-guard', 'voice-relay-sandbox-dry-run']) {
    expect(found).toContain(`tests/${name}.test.js`);
  }
});
