'use strict';

const { cleanSearchInput } = require('../../../shared/search-query.cjs');
const { readSearchPeriod } = require('../../../shared/search-period.cjs');

// Words typed in the Email search that name a state, not text in the mail. Each took the place of a filter button.
const STATES = ['unread', 'starred', 'important', 'snoozed', 'archived', 'sent'];
const MAIL_WORD = /^(e?mails?|messages?)$/i;

// "from richard", "cc:sam", 'subject:"spring offer"'. "to" is an everyday word, so it needs its colon or the first place.
const NAMED = '("[^"]+"|[^\\s"]+)';
const WITH_COLON = ['from', 'to', 'cc', 'subject'].map((field) => [field, new RegExp(`(?:^|\\s)${field}:\\s*${NAMED}`, 'i')]);
const IN_WORDS = [
  ['from', new RegExp(`(?:^|\\s)from\\s+${NAMED}`, 'i')],
  ['cc', new RegExp(`(?:^|\\s)cc\\s+${NAMED}`, 'i')],
  ['to', new RegExp(`^(?:(?:e?mails?|messages?|sent)\\s+)*to\\s+${NAMED}`, 'i')],
];
const FILE = /(?:^|\s)(?:has:\s*|(?:has|have|with)\s+(?:an?\s+)?)?attachments?(?=\s|$)|(?:^|\s)(?:has|have|with)\s+(?:an?\s+)?files?(?=\s|$)/i;
const OURS = /^(me|us|waves)$/i;

// Adds what the patterns name to `fields` and gives back the other words.
function takeFields(typed, patterns, fields) {
  let text = typed;
  for (const [field, pattern] of patterns) {
    const found = pattern.exec(text);
    if (!found) continue;
    fields[field] = found[1].replace(/^"|"$/g, '').replace(/[,.]+$/, '');
    // "emails sent to pat" still says "sent".
    text = text.replace(pattern, /\bsent\s+to\s/i.test(found[0]) ? ' sent ' : ' ');
  }
  return text;
}

function takeStates(typed, asked) {
  const found = Object.fromEntries(STATES.map((state) => [state, false]));
  const text = [];
  // The word for mail adds nothing beside a state or a field: "unread emails", "emails from richard".
  let skipMailWord = asked;
  for (const word of typed.split(/\s+/).filter(Boolean)) {
    const state = word.toLowerCase().replace(/[,.]+$/, '');
    const isState = STATES.includes(state);
    if (isState) found[state] = true;
    else if (!(skipMailWord && MAIL_WORD.test(word))) text.push(word);
    skipMailWord = isState || (skipMailWord && !text.length);
  }
  return { ...found, text: text.join(' ') };
}

// What the Email search was asked for: "unread invoices from richard last week" -> unread, from: 'richard', since and until
// (Eastern days), text: 'invoices'. `narrowed`: more
// was typed than the state of the mail. `today` is the Eastern day.
function emailSearchWords(raw, today) {
  const typed = cleanSearchInput(raw).replace(/\bbusiness (?:&|and) billing\b/gi, 'billing');
  // "subject:december" is a subject; "from last week" is a time.
  const fields = {};
  const { from: since, to: until, words } = readSearchPeriod(takeFields(typed, WITH_COLON, fields), today);
  const text = takeFields(words, IN_WORDS, fields);
  const hasFile = FILE.test(text);
  const asked = Boolean(since || until || hasFile || Object.keys(fields).length);
  const states = takeStates(text.replace(FILE, ' '), asked);
  // "from me" is what we sent.
  if (OURS.test(fields.from || '')) {
    delete fields.from;
    states.sent = true;
  }
  const narrowed = asked || states.sent || Boolean(states.text);
  return { ...states, fields, hasFile, since, until, narrowed };
}

module.exports = { emailSearchWords };
