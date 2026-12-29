#!/usr/bin/env node
/**
 * Stops a new cloud chat that would start without Adam's rules. `.claude/settings.json` runs it before `create_session`.
 *
 * A chat that gets this repository reads CLAUDE.md. Any other one knows only its brief, so the brief must carry the text of
 * docs/rules-for-any-chat.md. The text is printed, ready to paste. On any error it lets the chat start.
 */
const fs = require('fs');
const path = require('path');

const PAGE = path.join(__dirname, '../docs/rules-for-any-chat.md');
const REPO_RX = /[/:]waves-customer-portal(\.git)?\/?$/;

const flat = (text) => String(text || '').replace(/\s+/g, ' ');

/** The part of the page a brief carries: everything under its line. */
function rulesText() {
  return fs.readFileSync(PAGE, 'utf8').split('\n---\n')[1].trim();
}

function missingRules({ source_url: repository, prompt, append_system_prompt: system } = {}) {
  return !REPO_RX.test(repository || '') && !flat(`${system || ''} ${prompt || ''}`).includes(flat(rulesText()));
}

function main() {
  if (!missingRules(JSON.parse(fs.readFileSync(0, 'utf8')).tool_input)) return 0;
  process.stderr.write(`This chat would start without Adam's rules. Give it this repository (source_url), or add this text to its prompt:\n\n${rulesText()}\n`);
  return 2;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch {
    process.exitCode = 0;
  }
}

module.exports = { missingRules, rulesText };
