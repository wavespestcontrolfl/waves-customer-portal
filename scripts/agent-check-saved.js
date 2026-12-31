#!/usr/bin/env node
/**
 * Stops a one-time scheduled task that does not say whether its check is saved in the portal. `.claude/settings.json` runs it
 * before `send_later` and `create_trigger`.
 *
 * Adam does not reopen finished chats, so a check a chat promised him must be under Agents (docs/claude-portal-access.md).
 * The written rule was missed the night it was made. This reads only the task's own words: it cannot tell whether an id is real
 * or a label is true. A repeating task is a standing job, not a promised check. On any error it lets the task through.
 */
const fs = require('fs');

const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const LABEL = new RegExp(`\\bCheck:[\\s*\`]*(?:${ID}|own follow-up|not saved|not a check)`, 'i');

const SEND_BACK = [
  'Say in this task whether its check is saved for Adam. He does not reopen finished chats. Add one of these to its text, then schedule it again:',
  '- `Check: <id>` when you told Adam you will check, or he asked you to. Save it first with `promise_check` on the portal key, which gives the id. How: docs/claude-portal-access.md.',
  '- `Check: own follow-up` when you did not tell Adam about it. If you are about to tell him, save it instead.',
  '- `Check: not saved` when the portal refused to save it. Tell Adam now that the answer will be only in this chat.',
  '- `Check: not a check` for a reminder or another job Adam asked for.',
].join('\n');

function needsLabel({ cron_expression: repeats, message, prompt } = {}) {
  return !repeats && !LABEL.test(`${message || ''}\n${prompt || ''}`);
}

function main() {
  if (!needsLabel(JSON.parse(fs.readFileSync(0, 'utf8')).tool_input)) return 0;
  process.stderr.write(`${SEND_BACK}\n`);
  return 2;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch {
    process.exitCode = 0;
  }
}

module.exports = { needsLabel };
