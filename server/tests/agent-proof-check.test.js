const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/agent-proof-check.js');
const { judge, decision } = require(SCRIPT);

const adam = (text) => ({ type: 'user', origin: { kind: 'human' }, message: { content: [{ type: 'text', text }] } });
const result = (content) => ({ type: 'user', message: { content: [{ type: 'tool_result', content }] } });
const call = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
const counts = (message, lines = []) => judge(message, lines).counts;

test('it runs when a turn ends, through the settings', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8'));
  expect(hooks.Stop[0].hooks.map(({ command }) => command).join()).toContain('agent-proof-check.js');
});

test('a figure is proven by a tool result or by Adam, in any writing of the same number', () => {
  const lines = [adam('We pay $25 an hour.'), result('{"price":"38719.34","gas":25}'), result([{ type: 'text', text: 'miles: 33485' }])];
  expect(counts('The van cost $38,719 and has 33,485 miles. You pay $25 an hour.', lines)).toEqual({ figures: 3, unproven: 0, guesses: 0 });
  expect(counts('The van cost $41,200.', lines)).toEqual({ figures: 1, unproven: 1, guesses: 0 });
});

test('what the chat itself wrote before proves nothing', () => {
  const lines = [{ type: 'assistant', message: { content: [{ type: 'text', text: 'The tank holds 31 gallons.' }] } }];
  expect(counts('The tank holds 31 gallons.', lines).unproven).toBe(1);
});

test('his words count without an origin field; another agent\'s, a summary and the app\'s own notes do not', () => {
  const said = { type: 'user', message: { content: 'The tank holds 31 gallons.' } };
  const look = call('Bash', { command: 'node scripts/ask-first.js tank' });
  expect(counts('The tank holds 31 gallons.', [said]).unproven).toBe(0);
  expect(counts('It is probably fine.', [said, look, said]).guesses).toBe(1);
  expect(counts('It is probably fine.', [said, look, result('found')]).guesses).toBe(0);
  for (const other of [{ isMeta: true }, { isCompactSummary: true }, { origin: { kind: 'peer' } }]) {
    expect(counts('The tank holds 31 gallons.', [{ ...said, ...other }]).unproven).toBe(1);
  }
});

test('the difference of two proven figures in the answer is proven', () => {
  const lines = [result('38719.34 and 39797')];
  expect(counts('One says $38,719 and one $39,797, so the gap is $1,078.', lines).unproven).toBe(0);
  expect(counts('One says $38,719 and one $39,797, so the gap is $2,500.', lines).unproven).toBe(1);
});

test('two proven figures of one row divided are proven: a price for each pound, or what a bag covers', () => {
  const lines = [result('price 50.25, pack 12 lb, bag 25 lb, rate 2.3 lb')];
  expect(counts('| Bait | $50.25 for 12 lb | $4.19 |', lines).unproven).toBe(0);
  expect(counts('| Granules, 25 lb | 2.3 lb | 10,900 sq ft |', lines).unproven).toBe(0);
  expect(counts('| Bait | $25 for 25 lb | $1 |', lines).unproven).toBe(0);
  expect(counts('| Bait | $50.25 for 12 lb | $4.75 |', lines).unproven).toBe(1);
  expect(counts('The bait is $50.25. The pack is 12 lb. That is $4.19 a pound.', lines).unproven).toBe(1);
  expect(counts('| Bait | $50.25 for 13 lb | $3.87 |', lines).unproven).toBe(2);
});

test('a guess counts until the chat has looked in this turn', () => {
  const guess = 'The tank is probably the small one.';
  const looked = [adam('What tank?'), call('Bash', { command: 'curl https://portal.wavespestcontrol.com/api/mcp-admin' })];
  expect(counts(guess, [adam('What tank?')]).guesses).toBe(1);
  expect(counts(guess, looked).guesses).toBe(0);
  expect(counts(guess, [adam('What tank?'), call('Bash', { command: 'node scripts/ask-first.js tank' })]).guesses).toBe(0);
  expect(counts(guess, [...looked, adam('And the other van?')]).guesses).toBe(1);
});

test('code, links and bare numbers are not figures told to Adam', () => {
  expect(counts('PR #12427 is open. Run `sleep 40 minutes`. See [it](https://example.com/50%25).').figures).toBe(0);
});

test('switched on it sends a chat back once, with the sentence; until then it only counts', () => {
  const judged = judge('I think it is 31 gallons.', []);
  const { decision: answer, reason } = JSON.parse(decision(judged, false, true));
  expect(answer).toBe('block');
  expect(reason).toContain('I think it is 31 gallons.');
  expect(decision(judged, true, true)).toBe('');
  expect(decision(judged, false)).toBe('');
  expect(decision(judge('All good.', []), false, true)).toBe('');
});

test('input it cannot read never keeps a chat open', () => {
  expect(spawnSync('node', [SCRIPT], { encoding: 'utf8', input: 'not json' })).toMatchObject({ status: 0, stdout: '' });
});
