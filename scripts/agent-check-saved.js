#!/usr/bin/env node
/**
 * Stops a one-time scheduled task that does not say whether its check is saved in the portal, and a repeating one that belongs on
 * the portal's list of jobs (docs/claude-jobs.md). `.claude/settings.json` runs it before `send_later` and `create_trigger`.
 *
 * Adam does not reopen finished chats, so a check a chat promised him must be under Agents (docs/claude-portal-access.md).
 * The written rule was missed the night it was made. This reads only the task's own words: it cannot tell whether an id is real
 * or a label is true. On any error it lets the task through.
 */
const fs = require('fs');

const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const LABEL = new RegExp(`\\bCheck:[\\s*\`]*(?:${ID}|own follow-up|not saved|not a check)`, 'i');

const REPEATS = /\bRepeats:[\s*`]*(?:one watch|Adam asked)/i;

const SEND_BACK = [
  'Say in this task whether its check is saved for Adam. He does not reopen finished chats. Add one of these to its text, then schedule it again:',
  '- `Check: <id>` when you told Adam you will check, or he asked you to. Save it first with `promise_check` on the portal key, which gives the id. How: docs/claude-portal-access.md.',
  '- `Check: own follow-up` when you did not tell Adam about it. If you are about to tell him, save it instead.',
  '- `Check: not saved` when the portal refused to save it. Tell Adam now that the answer will be only in this chat.',
  '- `Check: not a check` for a reminder or another job Adam asked for.',
].join('\n');

const REPEATING = [
  'A repeating job goes on the portal\'s list, never into one Claude account (owner 2026-12-31): the account can run out, and the job stops.',
  'Add it to `JOBS` in server/services/claude-jobs.js with its page in docs/claude-jobs/. How: docs/claude-jobs.md. Two kinds may stay here. Add the line that is true to the text, then schedule it again:',
  '- `Repeats: one watch` when it follows one thing, such as one pull request, and ends with it.',
  '- `Repeats: Adam asked` when Adam asked for this one to run in this account.',
].join('\n');

// What to tell the chat, or null when the task may go ahead.
function sendBack({ cron_expression: repeats, message, prompt } = {}) {
  const text = `${message || ''}\n${prompt || ''}`;
  if (repeats) return REPEATS.test(text) ? null : REPEATING;
  return LABEL.test(text) ? null : SEND_BACK;
}

function main() {
  const say = sendBack(JSON.parse(fs.readFileSync(0, 'utf8')).tool_input);
  if (!say) return 0;
  process.stderr.write(`${say}\n`);
  return 2;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch {
    process.exitCode = 0;
  }
}

module.exports = { sendBack, SEND_BACK, REPEATING };
