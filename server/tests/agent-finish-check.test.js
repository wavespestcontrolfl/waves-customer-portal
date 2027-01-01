const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/agent-finish-check.js');
const { claimsNothingLeft, decision } = require(SCRIPT);
const run = (input) => spawnSync('node', [SCRIPT], { encoding: 'utf8', input });

test('a chat that says nothing is left is sent back to the whole goal, through the hook in the settings', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8'));
  expect(hooks.Stop[0].hooks[0].command).toContain('agent-finish-check.js');
  const { status, stdout } = run(JSON.stringify({ stop_hook_active: false, last_assistant_message: 'It is merged. Nothing is left to do here.' }));
  expect(status).toBe(0);
  const answer = JSON.parse(stdout);
  expect(answer.decision).toBe('block');
  expect(answer.reason).toContain('Read every message he sent');
  expect(answer.reason).toContain('Do not build anything he did not ask for');
});

test('it asks once in a turn, so a chat can always end', () => {
  expect(decision({ stop_hook_active: true, last_assistant_message: 'Nothing is left to do here.' })).toBe('');
});

test.each([
  "I've cancelled the follow-up check, so nothing is left to do here.",
  'There’s nothing left to do.',
  'Nothing else needs doing.',
  'No further action is needed.',
  'No remaining items.',
  'Everything is done.',
  "Everything you asked for is now live.",
  "That's everything.",
  'You’re all set.',
  'Finished, safe to archive. I checked both things you asked for.',
])('"%s" is a claim', (message) => expect(claimsNothingLeft(message)).toBe(true));

test.each([
  "The Codex review is still running, so there's nothing to do on the PR for now.",
  'The full tests are the only thing left before I merge.',
  'Not all five. Three are covered, one is mostly covered, and one we haven’t done.',
  'The fix is merged. Two items are still open.',
  'Nothing is texted to customers.',
  'This chat is not safe to archive yet: one question waits on you.',
  undefined,
])('"%s" is not a claim', (message) => expect(claimsNothingLeft(message)).toBe(false));

test('input it cannot read never keeps a chat open', () => {
  expect(run('not json')).toMatchObject({ status: 0, stdout: '' });
});
