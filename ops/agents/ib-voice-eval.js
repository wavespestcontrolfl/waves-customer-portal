#!/usr/bin/env node
'use strict';

/**
 * ib-voice-eval.js: READ-ONLY (no database, no real customer; --save writes one local file).
 *
 * Tests the short path for spoken Intelligence Bar commands (services/intelligence-bar/voice-fast.js) on made-up
 * commands, at $0: the model runs through the Claude CLI on the Max plan (never the paid API; the key is removed from
 * its environment), with the same instructions, words and field list the server sends. Then the server's own checks run
 * on the answers against a made-up customer list. No database, no real customer.
 *
 *   node ops/agents/ib-voice-eval.js <cases.json> [--model claude-haiku-5-5] [--save <file>]
 *
 * --save writes each command with the fields the model answered, the file the unit test replays
 * (server/tests/fixtures/ib-voice/recorded.json). Pass = 0 wrong cards and 90 of 100 right.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const VoiceFast = require(path.join(ROOT, 'server/services/intelligence-bar/voice-fast'));
const Question = require(path.join(ROOT, 'server/services/intelligence-bar/voice-question'));
const World = require(path.join(ROOT, 'server/tests/fixtures/ib-voice/world'));
const { score } = require(path.join(ROOT, 'server/tests/fixtures/ib-voice/score'));

const AT_ONCE = 6;
const screenText = (screen) => (screen.visitId ? 'one visit of one customer' : screen.customerId ? 'one customer' : '');

function askModel(model, input, cwd) {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const args = ['-p', '--model', model, '--effort', 'low', '--tools', '', '--strict-mcp-config', '--setting-sources', '',
    '--system-prompt', VoiceFast.SYSTEM, '--json-schema', JSON.stringify(VoiceFast.SCHEMA), '--output-format', 'json', input];
  return new Promise((resolve) => {
    const child = execFile('claude', args, { env, cwd, timeout: 90_000, maxBuffer: 1e7 }, (err, stdout) => {
      try { resolve(JSON.parse(stdout).structured_output || null); } catch { resolve(null); }
    });
    child.stdin.end();
  });
}

// want = a tool and its values, ['answer', 'words it must say'], or a kind. "first >> answer" = he answers the question the first
// command ran into; the two are read as one, as the server does (voice-question.js).
const wantOf = ([, , want, input]) => (want === 'answer' ? { kind: want, says: input } : input ? { tool: want, input } : { kind: want });
async function asOne(line, ask) {
  const [first, answer] = line.split(' >> ');
  if (!answer) return { words: line };
  const { fields, result } = await ask({ words: first });
  const command = result.kind === 'ask' && Question.together({ words: first, ...result }, answer);
  return command ? { ...command, exact: first, action: fields.action } : null;
}

// The Claude CLI searches the folder it starts in, so it starts in an empty one, never the Mac's whole temp folder.
async function main(argv) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-voice-eval-'));
  try { await run(argv, cwd); } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}

async function run(argv, cwd) {
  const value = (flag, fallback) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : fallback);
  const cases = JSON.parse(fs.readFileSync(argv[0], 'utf8'));
  const model = value('--model', 'claude-haiku-5-5');
  const rows = new Array(cases.length);
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < cases.length) {
      const i = next;
      next += 1;
      const [words, open] = cases[i];
      const screen = World.screenOf(open);
      const ask = async ({ words: said, exact, customerId, action }) => {
        const fields = await askModel(model, VoiceFast.modelInput(said, { screen: screenText(screen), now: World.NOW }), cwd);
        if (!fields || (action && fields.action !== action)) return { fields, result: { kind: 'full_bar', reason: fields ? 'another_action' : 'no_answer' } };
        return { fields, result: await VoiceFast.ground(fields, { words: said, exact, customerId, screen, now: World.NOW, find: World.find, technicianId: World.TECHNICIAN }) };
      };
      const one = await asOne(words, ask);
      const { fields, result } = one ? await ask(one) : { fields: {}, result: { kind: 'full_bar', reason: 'answer_not_joined' } };
      rows[i] = { case: cases[i], fields, said: one?.words, result, verdict: score(result, wantOf(cases[i])) };
    }
  }));
  for (const row of rows.filter((r) => r.verdict !== 'right')) {
    console.log(`${row.verdict.toUpperCase()}  "${row.case[0]}" [${row.case[1]}]\n   want ${JSON.stringify(row.case.slice(2))}\n   got  ${JSON.stringify(row.result.toolUse || row.result)}`);
  }
  const count = (verdict) => rows.filter((r) => r.verdict === verdict).length;
  console.log(`${model}: right ${count('right')} of ${rows.length}, wrong cards ${count('wrong')}, missed ${count('missed')}, no answer ${rows.filter((r) => !r.fields).length}`);
  if (argv.includes('--save')) fs.writeFileSync(value('--save'), `[\n${rows.map((r) => JSON.stringify({ case: r.case, fields: r.fields })).join(',\n')}\n]\n`);
}

if (require.main === module) main(process.argv.slice(2)).then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
module.exports = { wantOf };
