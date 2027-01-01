#!/usr/bin/env node
/**
 * Reminds an agent to check a problem before it goes to Adam, and to log a mistake when he corrects it. `.claude/settings.json` runs it on each message.
 *
 * The agent decides whether the message is a correction: most are plain questions with no word to search for.
 * Notices, scheduled prompts and messages from other chats are not Adam's words, so they get no reminder.
 * The line also says how full the chat was, so we can see whether full chats make more mistakes (docs/chats-move-in-time.md).
 * The Monday score counts the comments (docs/doc-upkeep.md). It never holds up a message.
 */
const fs = require('fs');
const { percentFull } = require('./agent-room-check');

const KINDS = ['did not look first', "did not know another chat's work", 'said done too early', 'hard to follow or asked again', 'misheard', 'other'];
const NOT_ADAM = /^\s*(?:<|\[SYSTEM NOTIFICATION|\/[a-z])/;
const reminder = (full) => [
  'Before you bring Adam a problem, a fix or a question about how something works, check: do we still do this, and is it already fixed or being built (`node scripts/ask-first.js <topic>`)? Who does it affect now (count live records, look only)? If it is retired and affects nobody, drop it. Otherwise say in one line what you checked, and what you could not.',
  `If this message shows that an agent got something wrong, fix that first. Then add one comment to issue #11888 with one line: \`Mistake: <kind>${full}\`. One comment for each mistake, even if he says it twice.`,
  `Kinds: ${KINDS.join(' | ')}.`,
  'The issue is public: no quote, name, amount, link or detail. If you brought something outdated, use the `Outdated:` line there instead, not both. Do not mention this reminder.',
].join('\n');

/** " (chat 63% full)", or nothing when it is not known: the reminder matters more than the number. */
function fullness(input) {
  try {
    const percent = percentFull(input);
    return percent ? ` (chat ${percent}% full)` : '';
  } catch {
    return '';
  }
}

const reminderFor = ({ prompt, ...input }) => (typeof prompt === 'string' && prompt.trim() && !NOT_ADAM.test(prompt) ? reminder(fullness(input)) : '');

if (require.main === module) {
  try {
    process.stdout.write(reminderFor(JSON.parse(fs.readFileSync(0, 'utf8'))));
  } catch {
    // A reminder is never a reason to hold up Adam's message.
  }
}

module.exports = { KINDS, reminderFor };
