#!/usr/bin/env node
/**
 * Checks an answer to Adam against what the chat looked up. `.claude/settings.json` runs it when a turn ends (owner 2027-01-01: "no guessing").
 *
 * - A figure (money, percent, or a number with a unit) is proven when a tool result or Adam's own words in this chat hold that number,
 *   or when it is the sum or the difference of two such figures in the same answer, or one divided by the other in the same sentence
 *   or table row: a price for each pound, or the square feet a bag covers at a rate for each 1,000.
 * - A guess ("probably", "I think") is allowed once the chat has asked the portal or the rulings in this turn: then it is honest doubt.
 *
 * It sends the counts, and up to three sentences, to the owner's own portal (`proof_count`), where the nightly job reads them
 * (docs/claude-jobs/facts-nightly.md). While SENDS_BACK is false it only counts. Once true, it sends the chat back once in a turn.
 * It reads words, so it is a floor and not a proof. On any error it lets the turn end.
 */
const fs = require('fs');
const { execFile } = require('child_process');

const SENDS_BACK = false;
const PORTAL = 'https://portal.wavespestcontrol.com/api/mcp-admin';
const FIGURE = /\$\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:%|(?:percent|gallons?|gal|miles|mpg|hours?|minutes|sq ?ft|square feet|acres?|oz|ounces|pounds|lbs?|visits|customers|invoices|leads)\b)/gi;
const GUESS = /\b(?:i (?:think|guess|assume|believe|suspect)|probably|presumably|most likely|not proven|(?:is|as|just|only) a guess|my guess)\b/i;
const LOOKED = /mcp-admin|ask-first\.js/;
const LOOK_UP_TOOL = /^mcp__.*waves/i;
const MAX_QUOTES = 3;

const blocksOf = ({ message }) => (Array.isArray(message?.content) ? message.content : [{ type: 'text', text: message?.content }]);
// A chat on a computer saves no `origin`; there, his words are the user lines that are not a tool result, a note of the app or a summary.
const isAdam = (line) => line.type === 'user' && !line.isMeta && !line.isCompactSummary && (line.origin?.kind || 'human') === 'human' && blocksOf(line).every(({ type }) => type !== 'tool_result');
const textOf = (content) => (typeof content === 'string' ? content : (content || []).map(({ text = '' }) => text).join('\n'));

/** What the chat was given (tool results and Adam's words), and whether it asked the portal or the rulings in this turn. */
function evidenceIn(lines) {
  const given = [];
  let looked = false;
  for (const line of lines) {
    if (isAdam(line)) looked = false;
    for (const block of blocksOf(line)) {
      if (block.type === 'tool_result') given.push(textOf(block.content));
      if (block.type === 'text' && isAdam(line)) given.push(block.text);
      if (block.type === 'tool_use' && (LOOK_UP_TOOL.test(block.name) || LOOKED.test(JSON.stringify(block.input)))) looked = true;
    }
  }
  return { numbers: numbersIn(given.join('\n')), looked };
}

const numbersIn = (text) => [...new Set((text.match(/\d[\d,]*(?:\.\d+)?/g) || []).map((number) => Number(number.replace(/,/g, ''))))];

/** The figure as written, or one that rounds to it: $38,719 is proven by 38719.34. */
function proven(figure, numbers) {
  const written = figure.match(/\d[\d,]*(?:\.\d+)?/)[0].replace(/,/g, '');
  const places = (written.split('.')[1] || '').length;
  return numbers.some((number) => number.toFixed(places) === Number(written).toFixed(places));
}

/** The evidence, and what two proven figures of the answer make together. */
function withSums(figures, numbers) {
  const own = figures.filter((figure) => proven(figure, numbers)).flatMap(numbersIn);
  return [...numbers, ...own.flatMap((a) => own.flatMap((b) => [a + b, Math.abs(a - b)]))];
}

/** What two proven figures of one sentence give when divided, also for each 1,000 sq ft, and rounded to three digits as he is told it. */
function withRates(sentence, numbers) {
  const own = (sentence.match(FIGURE) || []).filter((figure) => proven(figure, numbers)).flatMap(numbersIn).filter(Boolean);
  const rates = own.flatMap((a, at) => own.filter((_, other) => other !== at).flatMap((b) => [a / b, (a / b) * 1000]));
  return [...numbers, ...rates, ...rates.map((rate) => Number(rate.toPrecision(3)))];
}

const withoutCode = (text) => text.replace(/```[\s\S]*?```|`[^`\n]*`|\]\([^)]*\)/g, ' ');
const sentencesOf = (text) => withoutCode(text).split(/(?<=[.!?])\s+|\n+/).map((part) => part.trim()).filter(Boolean);

function judge(message, lines) {
  const { numbers: given, looked } = evidenceIn(lines);
  const sentences = sentencesOf(message);
  const numbers = withSums(sentences.flatMap((sentence) => sentence.match(FIGURE) || []), given);
  const judged = sentences.map((sentence) => {
    const figures = sentence.match(FIGURE) || [];
    const shown = withRates(sentence, numbers);
    return { sentence, figures: figures.length, unproven: figures.filter((figure) => !proven(figure, shown)).length, guess: !looked && GUESS.test(sentence) };
  });
  const sum = (key) => judged.reduce((total, row) => total + Number(row[key]), 0);
  return {
    counts: { figures: sum('figures'), unproven: sum('unproven'), guesses: sum('guess') },
    quotes: judged.filter((row) => row.unproven || row.guess).slice(0, MAX_QUOTES).map(({ sentence }) => sentence.slice(0, 200)),
  };
}

const sendBack = (quotes) => JSON.stringify({
  decision: 'block',
  reason: [
    'You told Adam something this chat has no proof for:',
    ...quotes.map((quote) => `- ${quote}`),
    'Look it up now: `look_up` on the portal (docs/claude-portal-access.md), then the look-up it names, or `node scripts/ask-first.js <topic>` for a ruling.',
    'Then write to him again, shorter: the right fact and where it came from. If you worked a number out, say from what. If the portal does not hold it, save it with `report_missing_fact` and say it is not there. Only ask him for what only he can know. Do not reword a guess to hide it, and do not mention this check.',
  ].join('\n'),
});

function decision({ counts, quotes }, alreadyAsked, sendsBack = SENDS_BACK) {
  return sendsBack && !alreadyAsked && counts.unproven + counts.guesses > 0 ? sendBack(quotes) : '';
}

const readLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

// A chat with no key gets a refusal, and nothing is counted.
function save(judged) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'proof_count', arguments: judged } });
  execFile('curl', ['-sS', '-m', '5', PORTAL, '-H', 'content-type: application/json', '-d', '@-'], () => {}).stdin.end(body);
}

if (require.main === module) {
  try {
    const { transcript_path: transcript, last_assistant_message: message, stop_hook_active: alreadyAsked } = JSON.parse(fs.readFileSync(0, 'utf8'));
    const judged = judge(message, readLines(transcript));
    if (judged.counts.figures + judged.counts.guesses) save(judged);
    process.stdout.write(decision(judged, alreadyAsked));
  } catch {
    // A check of the words is never a reason to keep a chat from ending its turn.
  }
}

module.exports = { judge, decision };
