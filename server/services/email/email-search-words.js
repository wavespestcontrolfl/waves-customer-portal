'use strict';

const { cleanSearchInput } = require('../../../shared/search-query.cjs');

// Words typed in the Email search that name a state, not text in the mail. Each took the place of a filter button.
const STATES = new Set(['unread', 'starred', 'important', 'snoozed', 'archived']);
const MAIL_WORD = /^(e?mails?|messages?)$/i;

// "unread invoices" -> { text: 'invoices', unread: true, starred: false, important: false, snoozed: false, archived: false }.
// "unread emails" is the state alone: the word for mail behind a state adds nothing.
function emailSearchWords(raw) {
  const found = { unread: false, starred: false, important: false, snoozed: false, archived: false };
  const text = [];
  let afterState = false;
  for (const word of cleanSearchInput(raw).replace(/\bbusiness (?:&|and) billing\b/gi, 'billing').split(/\s+/)) {
    const state = word.toLowerCase().replace(/[,.]+$/, '');
    if (STATES.has(state)) found[state] = true;
    else if (!(afterState && MAIL_WORD.test(word))) text.push(word);
    afterState = STATES.has(state);
  }
  return { ...found, text: text.join(' ') };
}

module.exports = { emailSearchWords };
