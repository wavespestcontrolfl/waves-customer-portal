/**
 * How many rows match a lookup, beside the page of them it returned. A list
 * tool reads one page; reporting the page's length as `total` told the owner
 * "30 quiet leads" when 45 matched (2026-12-26).
 */
const db = require('../../models/db');

const pageOf = (total, returned) => ({ total, returned_count: returned, has_more: total > returned });

// `query` is the page's own builder, so the count can never use other filters.
// A page that is not full already holds every match and needs no second read.
async function matchingTotals(query, { returned, limit }) {
  if (returned < limit) return pageOf(returned, returned);
  const matches = query.clone().clearOrder().clear('limit').as('matches');
  const { count } = await db(matches).count('* as count').first();
  return pageOf(Number(count), returned);
}

// For a scan that stops early: "20+" says there are more without counting them.
const atLeast = (count, more) => (more ? `${count}+` : count);

module.exports = { matchingTotals, pageOf, atLeast };
