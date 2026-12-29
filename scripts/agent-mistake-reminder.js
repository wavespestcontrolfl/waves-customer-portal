#!/usr/bin/env node
/**
 * Reminds an agent to log a mistake when Adam corrects it. `.claude/settings.json` runs it on each message.
 *
 * The agent decides whether the message is a correction: most are plain questions with no word to search for.
 * Notices, scheduled prompts and messages from other chats are not Adam's words, so they get no reminder.
 * The Monday score counts the comments (docs/doc-upkeep.md). It never holds up a message.
 */
const fs = require('fs');

const KINDS = ['did not look first', "did not know another chat's work", 'said done too early', 'hard to follow or asked again', 'misheard', 'other'];
const NOT_ADAM = /^\s*(?:<|\[SYSTEM NOTIFICATION|\/[a-z])/;
const REMINDER = [
  'If this message shows that an agent got something wrong, fix that first. Then add one comment to issue #11888 with one line: `Mistake: <kind>`. One comment for each mistake, even if he says it twice.',
  `Kinds: ${KINDS.join(' | ')}.`,
  'The issue is public: no quote, name, amount, link or detail. If you brought something outdated, use the `Outdated:` line there instead, not both. Do not mention this reminder.',
].join('\n');

const reminderFor = (prompt) => (typeof prompt === 'string' && prompt.trim() && !NOT_ADAM.test(prompt) ? REMINDER : '');

if (require.main === module) {
  try {
    process.stdout.write(reminderFor(JSON.parse(fs.readFileSync(0, 'utf8')).prompt));
  } catch {
    // A reminder is never a reason to hold up Adam's message.
  }
}

module.exports = { KINDS, reminderFor };
