'use strict';

const { cleanSearchInput } = require('../../shared/search-query.cjs');
const { readSearchPeriod } = require('../../shared/search-period.cjs');
const { etDateString, startOfETDay, addETDays } = require('../utils/datetime-et');

// Rows whose time `column` falls on the typed days (Eastern, both ends included; null leaves that end open).
function wherePeriod(query, column, { from, to }) {
  if (from) query.where(column, '>=', startOfETDay(from));
  if (to) query.where(column, '<', startOfETDay(addETDays(startOfETDay(to), 1)));
  return query;
}

// What one section's search was asked for. `phrases` are that section's own words: [name, pattern].
// "missed calls last week from pat" -> found.missed, period, text "from pat". Words in quotes are only text.
function readTypedSearch(raw, phrases, { today = etDateString(), ahead = false } = {}) {
  const { from, to, words } = readSearchPeriod(cleanSearchInput(raw), today, { ahead });
  const found = {};
  const quoted = words.match(/"[^"]*"/g) || [];
  let text = words.replace(/"[^"]*"/g, ' ');
  for (const [name, pattern] of phrases) {
    const match = pattern.exec(text);
    if (!match) continue;
    found[name] = match;
    text = text.replace(pattern, ' ');
  }
  return { found, period: { from, to }, text: [text, ...quoted].join(' ').replace(/"/g, '').trim().replace(/\s+/g, ' ') };
}

module.exports = { readTypedSearch, wherePeriod };
