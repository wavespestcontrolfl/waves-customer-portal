'use strict';

const { WAVES_LOCATIONS } = require('../config/locations');
const { applyListSearch } = require('./list-search-sql');
const { readTypedSearch, wherePeriod } = require('./typed-search');
const { whereHasRealReply, whereNeedsRealReply } = require('./review-reply/draft-prefix');

const NUMBERS = ['one', 'two', 'three', 'four', 'five'];
const word = (words) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?:\\s+reviews?)?(?![\\p{L}\\p{N}])`, 'iu');
const PHRASES = [
  ['stars', word(`([1-5]|${NUMBERS.join('|')})[ -]?stars?`)],
  ['unanswered', word('unanswered|not answered|no (?:reply|answer)|needs? (?:a )?(?:reply|answer)')],
  ['answered', word('answered|replied')],
];

const quoted = (value) => `'${String(value).replace(/'/g, "''")}'`;
const LOCATION_NAME_SQL = `CASE google_reviews.location_id ${WAVES_LOCATIONS.map(({ id, name }) => `WHEN ${quoted(id)} THEN ${quoted(name)}`).join(' ')} END`;
const TEXT = ['google_reviews.reviewer_name', 'google_reviews.review_text', 'customers.first_name', 'customers.last_name',
  "CONCAT_WS(' ', customers.first_name, customers.last_name)", LOCATION_NAME_SQL];

// The Reviews search over google_reviews and customers: "5 star last month", "unanswered venice", "1 star ants".
function applyReviewSearch(query, search) {
  const { found, period, text } = readTypedSearch(search, PHRASES);
  if (found.stars) {
    const typed = found.stars[1].toLowerCase();
    query.where('google_reviews.star_rating', Number(typed) || NUMBERS.indexOf(typed) + 1);
  }
  // A review Google removed can no longer be answered.
  if (found.unanswered) query.modify(whereNeedsRealReply, 'google_reviews.review_reply').whereNull('google_reviews.missing_since');
  if (found.answered) query.modify(whereHasRealReply, 'google_reviews.review_reply');
  wherePeriod(query, 'google_reviews.review_created_at', period);
  if (!text) return query;
  return applyListSearch(query, text, {
    nameGroups: [['google_reviews.reviewer_name'], ['customers.first_name', 'customers.last_name']],
    textExprs: TEXT,
  });
}

module.exports = { applyReviewSearch };
