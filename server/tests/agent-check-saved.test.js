const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/agent-check-saved.js');
const { needsLabel } = require(SCRIPT);
const run = (input) => spawnSync('node', [SCRIPT], { encoding: 'utf8', input });
const ID = '00000000-0000-4000-8000-000000000001';

test('a one-time task must say whether its check is saved', () => {
  expect(needsLabel({ message: 'Check whether it is live and tell Adam.', delay_minutes: 60 })).toBe(true);
  expect(needsLabel({ prompt: `Check order ${ID}.`, run_once_at: '2027-01-05T11:00:00Z' })).toBe(true);
  expect(needsLabel({ message: 'Check: <id>' })).toBe(true);
  expect(needsLabel({ message: `**Check:** \`${ID}\`` })).toBe(false);
  expect(needsLabel({ message: `Is it live?\nCheck: ${ID}` })).toBe(false);
  expect(needsLabel({ prompt: `Check: ${ID}`, run_once_at: '2027-01-05T11:00:00Z' })).toBe(false);
});

test.each(['own follow-up', 'not saved', 'not a check'])('"Check: %s" lets it through', (label) => {
  expect(needsLabel({ message: `Look again. Check: ${label}` })).toBe(false);
});

test('a repeating task is a standing job, not a promised check', () => {
  expect(needsLabel({ prompt: 'Weekly cleanup.', cron_expression: '17 2 * * 2' })).toBe(false);
});

test('the hook stops the task and says how to save the check, and an error lets it through', () => {
  const stopped = run(JSON.stringify({ tool_input: { message: 'x' } }));
  expect(stopped.status).toBe(2);
  expect(stopped.stderr).toContain('promise_check');
  expect(run(JSON.stringify({ tool_input: { message: 'Check: own follow-up' } })).status).toBe(0);
  expect(run('not json').status).toBe(0);
});

test('it runs before the two tools that schedule a task, and not before the others', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8'));
  const { matcher } = hooks.PreToolUse.find(({ hooks: [{ command }] }) => command.includes('agent-check-saved.js'));
  const runs = (tool) => new RegExp(`^(?:${matcher})$`).test(`mcp__claude-code-remote__${tool}`);
  expect(['send_later', 'create_trigger', 'update_trigger', 'create_session'].map(runs)).toEqual([true, true, false, false]);
});
