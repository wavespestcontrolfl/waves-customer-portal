'use strict';

const { cleanSearchInput } = require('../../../shared/search-query.cjs');
const { readSearchPeriod } = require('../../../shared/search-period.cjs');

// Words typed in the Email search that name a state, not text in the mail. Each took the place of a filter button.
const STATES = ['unread', 'starred', 'important', 'snoozed', 'archived', 'sent'];
const MAIL_WORD = /^(e?mails?|messages?)$/i;

// "from richard", "cc:sam", 'subject:"spring offer"'. "to" is an everyday word, so it needs its colon or the first place.
// Each pattern also reads past words in quotes, so what stands inside them is never a field.
const NAMED = '"[^"]+"|[^\\s"]+';
const WITH_COLON = new RegExp(`"[^"]*"|(?<!\\S)(?<field>from|to|cc|subject):\\s*(?<value>${NAMED})`, 'gi');
const IN_WORDS = new RegExp(`"[^"]*"|(?<!\\S)(?<field>from|cc)\\s+(?<value>${NAMED})|^(?<before>(?:(?:e?mails?|messages?|sent)\\s+)*)to\\s+(?<to>${NAMED})`, 'gi');
const FILE = /"[^"]*"|(?<!\S)(?:(?:has:\s*|(?:has|have|with)\s+(?:an?\s+)?)?attachments?|(?:has|have|with)\s+(?:an?\s+)?files?)(?!\S)/gi;
const OURS = /^(me|us|waves)$/i;

// Adds what the pattern names to `fields` and gives back the other words.
function takeFields(typed, pattern, fields) {
  return typed.replace(pattern, (...match) => {
    const { field, value, before, to } = match.at(-1);
    const name = to ? 'to' : field?.toLowerCase();
    if (!name || fields[name]) return match[0];
    fields[name] = (to || value).replace(/^"|"$/g, '').replace(/[,.]+$/, '');
    // "emails sent to pat" still says "sent".
    return /\bsent\s/i.test(before || '') ? ' sent ' : ' ';
  });
}

function takeStates(typed, asked) {
  const found = Object.fromEntries(STATES.map((state) => [state, false]));
  const text = [];
  // The word for mail adds nothing beside a state or a field: "unread emails", "emails from richard".
  let skipMailWord = asked;
  for (const word of typed.match(/"[^"]*"|\S+/g) || []) {
    const state = word.toLowerCase().replace(/[,.]+$/, '');
    const isState = STATES.includes(state);
    if (isState) found[state] = true;
    else if (!(skipMailWord && MAIL_WORD.test(word))) text.push(word);
    skipMailWord = isState || (skipMailWord && !text.length);
  }
  // The quotes kept their words together until here. The mail itself has none.
  return { ...found, text: text.join(' ').replace(/"/g, '').trim() };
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
  let hasFile = false;
  const other = text.replace(FILE, (found) => {
    if (found.startsWith('"')) return found;
    hasFile = true;
    return ' ';
  });
  const asked = Boolean(since || until || hasFile || Object.keys(fields).length);
  const states = takeStates(other, asked);
  // "from me" is what we sent.
  if (OURS.test(fields.from || '')) {
    delete fields.from;
    states.sent = true;
  }
  const narrowed = asked || states.sent || Boolean(states.text);
  return { ...states, fields, hasFile, since, until, narrowed };
}

module.exports = { emailSearchWords };
