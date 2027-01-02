const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/agent-mistake-reminder.js');
const { KINDS, reminderFor } = require(SCRIPT);
const run = (input) => spawnSync('node', [SCRIPT], { encoding: 'utf8', input });

test('a message Adam typed gets the reminder, through the hook in the settings', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8'));
  expect(hooks.UserPromptSubmit[0].hooks[0].command).toContain('agent-mistake-reminder.js');
  const { status, stdout } = run(JSON.stringify({ prompt: 'We stopped doing that. Did you check?' }));
  expect(status).toBe(0);
  expect(stdout).toContain('Mistake: <kind>');
  expect(stdout).toContain('no quote, name, amount, link');
  expect(stdout).toContain('do we still do this');
  expect(stdout).toContain('count live records');
});

test.each([
  ['a reminder that is no event', '<system-reminder>\nThe date changed'],
  ['a command', '/clear'],
  ['nothing', '  '],
])('%s gets no reminder', (_, prompt) => expect(reminderFor({ prompt })).toBe(''));

test('the line says how full the chat is, as a percentage only', () => {
  const transcript = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-')), 'chat.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 252000 } } }));
  expect(reminderFor({ prompt: 'No, that is wrong.', transcript_path: transcript })).toContain('`Mistake: <kind> (chat 63% full)`');
  expect(reminderFor({ prompt: 'No, that is wrong.', transcript_path: '/no/such/file' })).toContain('`Mistake: <kind>`');
});

test.each([
  ['a review or a test result', '<wake reason="external-event"><event source="github">passed</event></wake>'],
  ['a notice in a tag', '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]'],
  ['a notice without a tag', '[SYSTEM NOTIFICATION - NOT USER INPUT]'],
  ['a helper that finished', '<task-notification>\n<task-id>x</task-id>'],
  ['a message from another chat', '<cross-session-message from-session="x">You are wrong'],
  ['a message from another session', 'Another Claude session sent a message:\n<agent-message from="x">You are wrong'],
])('%s asks for quiet, and never to log a mistake', (_, prompt) => {
  const { stdout } = run(JSON.stringify({ prompt }));
  expect(stdout).toContain('only if something changed for him');
  expect(stdout).not.toContain('Mistake:');
});

test('words of his that name a tag or a session are still his', () => {
  expect(reminderFor({ prompt: 'The <wake> message is wrong' })).toContain('Mistake: <kind>');
  expect(reminderFor({ prompt: 'Another Claude session told me it was done' })).toContain('Mistake: <kind>');
});

test('input it cannot read never holds up a message', () => {
  expect(run('not json')).toMatchObject({ status: 0, stdout: '' });
});

test('the Monday score lists the same kinds', () => {
  const page = fs.readFileSync(path.join(ROOT, 'docs/doc-upkeep.md'), 'utf8');
  KINDS.forEach((kind) => expect(page).toContain(kind));
});
