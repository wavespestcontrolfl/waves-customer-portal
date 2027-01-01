#!/usr/bin/env node
/**
 * Sends an agent back once when it tells Adam that nothing is left. `.claude/settings.json` runs it when a turn ends.
 *
 * Agents measured "nothing left" against their last PR, not against everything Adam asked, so he had to ask again to hear what was open.
 * It reads only the words of the last message, so it cannot tell a true claim from a false one: the agent does that.
 * It asks once in a turn (`stop_hook_active`). On any error it lets the turn end.
 */
const fs = require('fs');

const CLAIMS = [
  /\bnothing(?:\s+(?:else|more|further))?(?:\s+is|\s+was|['’]s)?\s+(?:left|remaining|remains|outstanding|pending)\b/i,
  /\bnothing\s+(?:else|more|further)\s+(?:to do|to add|to fix|needs|is needed|for me)\b/i,
  /\bno\s+(?:(?:further|more|other)\s+(?:work|steps|action|tasks)|(?:remaining|outstanding)\s+\w+)\b/i,
  /\b(?:everything|all of it|all of this|the whole job)(?:\s+(?:you asked(?: for)?|on (?:the|your) list))?(?:\s+is|\s+are|['’]s)\s+(?:now\s+)?(?:done|finished|complete|completed|merged|live)\b/i,
  /\b(?:that['’]s everything|(?:we['’]re|you['’]re|i['’]m)\s+all\s+(?:done|set)|all\s+(?:done|finished))\b/i,
  /\bfinished,?\s+(?:and\s+)?safe to archive\b/i,
];

const SEND_BACK = [
  'You told Adam that nothing is left. Check that against his whole goal, not your last PR or step:',
  '1. Read every message he sent in this chat again, with each picture, link and list he shared. Write down each thing he asked for and each item on those lists, and put them in `asks` of the portal note (docs/questions-for-adam.md).',
  '2. Add what you put off, skipped, could not check, or said you would do later.',
  '3. For each one, look at the proof now: done, not done, or waiting on Adam.',
  '4. Do what is not done if he already said yes to it. Do not build anything he did not ask for, and ask first for anything on the "Always ask Adam" list in CLAUDE.md.',
  'Then write to him in short, plain words: what is still open, what you chose not to do and why, and what waits on him. If all of it is done, say in one line what you checked. Say "Finished, safe to archive" only if the chat meets "Close a finished chat" in CLAUDE.md. Do not mention this check.',
].join('\n');

const claimsNothingLeft = (message) => typeof message === 'string' && CLAIMS.some((claim) => claim.test(message));

function decision({ stop_hook_active: alreadyAsked, last_assistant_message: message } = {}) {
  return !alreadyAsked && claimsNothingLeft(message) ? JSON.stringify({ decision: 'block', reason: SEND_BACK }) : '';
}

if (require.main === module) {
  try {
    process.stdout.write(decision(JSON.parse(fs.readFileSync(0, 'utf8'))));
  } catch {
    // A check of the words is never a reason to keep a chat from ending its turn.
  }
}

module.exports = { claimsNothingLeft, decision };
