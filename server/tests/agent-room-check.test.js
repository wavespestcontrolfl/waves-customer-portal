const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/agent-room-check.js');

const answer = (tokens, more = {}) => ({ type: 'assistant', message: { usage: { input_tokens: 2, cache_read_input_tokens: tokens - 1002, cache_creation_input_tokens: 600, output_tokens: 400 } }, ...more });
const env = { ...process.env };
delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Ends a turn of one chat through the real hook, and gives what the chat is told. */
function endTurn(lines, input = {}, extraEnv = {}) {
  const transcript = path.join(dir, 'chat.jsonl');
  fs.writeFileSync(transcript, lines.map((line) => JSON.stringify(line)).join('\n'));
  const { status, stdout } = spawnSync('node', [SCRIPT], {
    encoding: 'utf8',
    env: { ...env, TMPDIR: dir, ...extraEnv },
    input: JSON.stringify({ session_id: 's1', transcript_path: transcript, stop_hook_active: false, context_window: { context_window_size: 1000000 }, background_tasks: [], ...input }),
  });
  expect(status).toBe(0);
  return stdout && JSON.parse(stdout).hookSpecificOutput.additionalContext;
}

test('it runs when a turn ends, through the settings', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8'));
  expect(hooks.Stop[0].hooks.map(({ command }) => command).join()).toContain('agent-room-check.js');
});

test('a chat at 80% is told once to move, and told when to stay', () => {
  expect(endTurn([answer(316000)])).toBe('');
  const told = endTurn([answer(320000)]);
  expect(told).toContain('about 80% full');
  expect(told).toContain('docs/chats-move-in-time.md');
  expect(told).toContain('stay, and finish here');
  expect(told).toContain('Only if that is over 400,000 and the chat is under 80% of');
  expect(endTurn([answer(330000)])).toBe('');
});

test('after it was condensed it can be told again', () => {
  const condensed = { type: 'user', isCompactSummary: true, message: { content: 'Summary' } };
  expect(endTurn([answer(340000)])).toContain('85% full');
  expect(endTurn([answer(360000), condensed])).toBe('');
  expect(endTurn([answer(360000), condensed, answer(324000)])).toContain('81% full');
});

test('a chat condensed and filled up again within one turn is told again, once', () => {
  const condensed = { type: 'user', isCompactSummary: true, message: { content: 'Summary' } };
  expect(endTurn([answer(340000)])).toContain('85% full');
  expect(endTurn([answer(340000), condensed, answer(324000)])).toContain('81% full');
  expect(endTurn([answer(340000), condensed, answer(324000), answer(330000)])).toBe('');
});

test('it waits while helper agents run, and a test run does not hold it back', () => {
  expect(endTurn([answer(340000)], { background_tasks: [{ type: 'subagent', status: 'running' }] })).toBe('');
  expect(endTurn([answer(340000)], { background_tasks: [{ type: 'shell', status: 'running' }] })).toContain('85% full');
});

test('it never adds to a turn that a check already sent back, and still tells the chat later', () => {
  expect(endTurn([answer(340000)], { stop_hook_active: true })).toBe('');
  expect(endTurn([answer(340000)])).toContain('85% full');
});

test("a helper's own size does not count", () => {
  expect(endTurn([answer(120000), answer(390000, { isSidechain: true })])).toBe('');
});

test('a larger chat counts against its own size once it has passed the usual one', () => {
  expect(endTurn([answer(500000)])).toBe('');
  expect(endTurn([answer(810000)])).toContain('81% full');
});

test('a larger chat told early is told again at 80% of its own size, even within one turn', () => {
  expect(endTurn([answer(340000)])).toContain('85% full');
  expect(endTurn([answer(390000)])).toBe('');
  expect(endTurn([answer(390000), answer(500000), answer(810000)])).toContain('81% full');
  expect(endTurn([answer(820000)])).toBe('');
});

test('a size set for the chat wins, and a smaller model keeps its own', () => {
  expect(endTurn([answer(330000)], {}, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '800000' })).toBe('');
  expect(endTurn([answer(170000)], { context_window: { context_window_size: 200000 } })).toContain('85% full');
});

test('input it cannot read never keeps a chat open', () => {
  expect(spawnSync('node', [SCRIPT], { encoding: 'utf8', input: 'not json' })).toMatchObject({ status: 0, stdout: '' });
  expect(endTurn([{ type: 'assistant', message: {} }])).toBe('');
});
