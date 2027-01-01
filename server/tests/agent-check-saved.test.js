const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/agent-check-saved.js');
const { sendBack, SEND_BACK, REPEATING } = require(SCRIPT);
const run = (input) => spawnSync('node', [SCRIPT], { encoding: 'utf8', input });
const ID = '00000000-0000-4000-8000-000000000001';

test('a one-time task must say whether its check is saved', () => {
  expect(sendBack({ message: 'Check whether it is live and tell Adam.', delay_minutes: 60 })).toBe(SEND_BACK);
  expect(sendBack({ prompt: `Check order ${ID}.`, run_once_at: '2027-01-05T11:00:00Z' })).toBe(SEND_BACK);
  expect(sendBack({ message: 'Check: <id>' })).toBe(SEND_BACK);
  expect(sendBack({ message: `**Check:** \`${ID}\`` })).toBeNull();
  expect(sendBack({ message: `Is it live?\nCheck: ${ID}` })).toBeNull();
  expect(sendBack({ prompt: `Check: ${ID}`, run_once_at: '2027-01-05T11:00:00Z' })).toBeNull();
});

test.each(['own follow-up', 'not saved', 'not a check'])('"Check: %s" lets it through', (label) => {
  expect(sendBack({ message: `Look again. Check: ${label}` })).toBeNull();
});

test('a repeating job is sent to the portal\'s list, whatever its check says', () => {
  const weekly = (prompt) => sendBack({ prompt, cron_expression: '17 2 * * 2' });
  expect(weekly('Weekly cleanup.')).toBe(REPEATING);
  expect(weekly(`Weekly cleanup. Check: ${ID}`)).toBe(REPEATING);
  expect(weekly('Watch pull request 12. Repeats: one watch')).toBeNull();
  expect(weekly('Monday reminder. Repeats: Adam asked')).toBeNull();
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
