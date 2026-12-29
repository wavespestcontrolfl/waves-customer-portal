const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/agent-brief-check.js');
const { missingRules, rulesText } = require(SCRIPT);
const run = (input) => spawnSync('node', [SCRIPT], { encoding: 'utf8', input });

test('a new chat needs this repository or the rules in its brief', () => {
  expect(missingRules({ prompt: 'Look up two suppliers.' })).toBe(true);
  expect(missingRules({ prompt: 'x', source_url: 'https://github.com/wavespestcontrolfl/wavespestcontrol-astro' })).toBe(true);
  expect(missingRules({ prompt: 'x', source_url: 'https://github.com/wavespestcontrolfl/waves-customer-portal.git' })).toBe(false);
  expect(missingRules({ prompt: `Look up two suppliers.\n\n${rulesText().replace(/\n/g, '\n  ')}` })).toBe(false);
  expect(missingRules({ prompt: 'x', append_system_prompt: rulesText() })).toBe(false);
});

test('the hook stops the chat with the text to paste, and an error lets it start', () => {
  const stopped = run(JSON.stringify({ tool_input: { prompt: 'x' } }));
  expect(stopped.status).toBe(2);
  expect(stopped.stderr).toContain(rulesText());
  expect(run('not json').status).toBe(0);
  const { hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8'));
  const entry = hooks.PreToolUse.find(({ hooks: [{ command }] }) => command.includes('agent-brief-check.js'));
  expect('mcp__claude-code-remote__create_session').toMatch(new RegExp(`^(?:${entry.matcher})$`));
});

test("the page has the same list of Adam's decisions as CLAUDE.md", () => {
  const list = /\*\*Always Adam's decision[^\n]*\n((?: {2}- [^\n]*\n)+)/.exec(fs.readFileSync(path.join(ROOT, 'CLAUDE.md'), 'utf8'))[1];
  expect(rulesText()).toContain(list.replace(/^ {2}/gm, '').trim());
});
