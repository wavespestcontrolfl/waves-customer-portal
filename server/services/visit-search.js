'use strict';

const { cleanSearchInput } = require('../../shared/search-query.cjs');
const { readTypedSearch } = require('./typed-search');
const { etDateString, addETDays, startOfETDay } = require('../utils/datetime-et');

const word = (words) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?:\\s+(?:visits?|appointments?|services?))?(?![\\p{L}\\p{N}])`, 'iu');
const PHRASES = [
  ['cancelled', word('cancell?ed')],
  ['completed', word('completed|finished')],
  ['past', word('past|previous')],
];
// On a calendar "friday" is the coming one. In quotes it is only text.
const BARE_WEEKDAY = /(?<!\b(?:last|this|next) )\b((?:mon|tues|wednes|thurs|fri|satur|sun)day)\b(?=[^"]*(?:"[^"]*"[^"]*)*$)/gi;
// Before the first visit on file.
const EVER = '2000-01-01';

// What the Schedule search was asked for, as the filters of GET /admin/schedule/list. A name alone finds what is coming up;
// "smith past", "smith cancelled", "smith last month" and "tomorrow" look where they say. Days with no year are the nearest
// ones: "jan 5" said in December is next week.
function visitSearchFilters(raw, today = etDateString()) {
  const { found, period, text } = readTypedSearch(cleanSearchInput(raw).replace(BARE_WEEKDAY, 'this $1'), PHRASES, { today, ahead: true });
  const status = ['cancelled', 'completed'].find((name) => found[name]);
  const upcomingOnly = !status && !found.past && !period.from && !period.to;
  const past = found.past && !(period.to < today);
  const to = past ? etDateString(addETDays(startOfETDay(today), -1)) : period.to;
  // "Smith until friday" starts today; "smith cancelled" and "smith until dec 1" look back.
  const ahead = upcomingOnly || (!status && !past && to >= today);
  const from = period.from || (ahead ? today : EVER);
  return { search: text, status, from, to, upcomingOnly, newestFirst: from < today && !(to >= today) };
}

// What a list request asks for. `typed=1` (the Schedule search) reads the days and the state from the typed words; the list
// view sends them as filters and its words stay words.
function visitListRequest({ typed, from, to, status, search }) {
  if (typed !== '1') return { from, to, status, search, order: 'asc', answer: {} };
  const { newestFirst, upcomingOnly, ...filters } = visitSearchFilters(search);
  return { ...filters, order: newestFirst ? 'desc' : 'asc', answer: { upcomingOnly } };
}

module.exports = { visitSearchFilters, visitListRequest };
