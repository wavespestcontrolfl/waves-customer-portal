/**
 * The days two periods are compared over, each { from, to } in Eastern days (YYYY-MM-DD, both included).
 */
const { addDateOnlyDays, diffDateOnlyDays } = require('../../utils/date-only');

/** The first `days` days of a period, or all of it when it is shorter. */
function firstDays({ from, to }, days) {
  const cut = addDateOnlyDays(from, days - 1);
  return { from, to: cut < to ? cut : to };
}

/** Two finished periods compare whole. One still running has only its days so far, so both are cut to that many. */
function comparedDays(a, b, today) {
  const soFar = [a, b].filter((p) => p.from <= today && p.to >= today).map((p) => diffDateOnlyDays(p.from, today) + 1);
  return [a, b].map((p) => (soFar.length ? firstDays(p, Math.min(...soFar)) : { from: p.from, to: p.to }));
}

module.exports = { comparedDays, firstDays };
