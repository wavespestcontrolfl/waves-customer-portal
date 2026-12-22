// The related tests moved from the pre-push hook to GitHub on 2026-12-21. If the job
// stopped running or stopped being strict, nothing would run them before Codex.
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
