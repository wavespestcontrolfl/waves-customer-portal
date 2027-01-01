#!/usr/bin/env node
/**
 * Reminds an agent to check a problem before it goes to Adam, and to log a mistake when he corrects it. `.claude/settings.json` runs it on each message.
 *
 * The agent decides whether the message is a correction: most are plain questions with no word to search for.
 * Notices, scheduled prompts and messages from other chats are not Adam's words, so they get no reminder.
 * An event that wakes a chat (a review, a test result, a helper's report) gets the other one: be quiet unless something changed for him
 * (owner "Yes." 2027-01-01, less noise).
 * The Monday score counts the comments (docs/doc-upkeep.md). It never holds up a message.
 */
const fs = require('fs');

const KINDS = ['did not look first', "did not know another chat's work", 'said done too early', 'hard to follow or asked again', 'misheard', 'other'];
const NOT_ADAM = /^\s*(?:<|\[SYSTEM NOTIFICATION|Another Claude session sent a message:|\/[a-z])/;
const EVENT = /^\s*(?:<system-reminder>\s*)?(?:<(?:wake|task-notification|agent-message|cross-session-message)\b|\[SYSTEM NOTIFICATION|Another Claude session sent a message:)/;
const QUIET = [
  'Adam did not write this. An event started this turn, and what you write at its end reaches him as a message. Do the work first.',
  'Write to him only if something changed for him: it is merged or live, something broke that he would notice, it needs his answer, or all of it is done. Say only that, in short plain words.',
  'Otherwise end with one line of at most ten words, such as "Still testing. Nothing needed from you." No recap, no pull request numbers, no list of checks. Do not mention this note.',
].join('\n');
const REMINDER = [
  'Before you bring Adam a problem, a fix or a question about how something works, check: do we still do this, and is it already fixed or being built (`node scripts/ask-first.js <topic>`)? Who does it affect now (count live records, look only)? If it is retired and affects nobody, drop it. Otherwise say in one line what you checked, and what you could not.',
  'If this message shows that an agent got something wrong, fix that first. Then add one comment to issue #11888 with one line: `Mistake: <kind>`. One comment for each mistake, even if he says it twice.',
  `Kinds: ${KINDS.join(' | ')}.`,
  'The issue is public: no quote, name, amount, link or detail. If you brought something outdated, use the `Outdated:` line there instead, not both. Do not mention this reminder.',
].join('\n');

function reminderFor(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return '';
  if (EVENT.test(prompt)) return QUIET;
  return NOT_ADAM.test(prompt) ? '' : REMINDER;
}

if (require.main === module) {
  try {
    process.stdout.write(reminderFor(JSON.parse(fs.readFileSync(0, 'utf8')).prompt));
  } catch {
    // A reminder is never a reason to hold up Adam's message.
  }
}

module.exports = { KINDS, reminderFor };
