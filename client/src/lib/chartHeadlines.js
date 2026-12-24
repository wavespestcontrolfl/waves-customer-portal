// Rules for the words over each report chart: { say, sub, bad }. `say` is what the chart shows; `sub` is one gray line on what it is.
// Every sentence is fixed (searchHeadlines.js, salesHeadlines.js, teamHeadlines.js) and filled with the chart's own
// numbers, so it can never say something the chart does not show. No model writes these. Problems come first.

// A smaller change than this reads as level; fewer than MIN_BASE things say nothing about a rate.
export const STEADY_PCT = 5;
export const MIN_BASE = 20;

export const count = (n) => Number(n || 0).toLocaleString("en-US");
export const dollars = (n) => `$${count(Math.round(Number(n) || 0))}`;

// Percent change, or null when there is too little to compare.
export function changePct(now, before) {
  if (!(before >= MIN_BASE) || !Number.isFinite(now)) return null;
  return Math.round(((now - before) / before) * 100);
}

// The one row with the highest value, or null when two tie or none has any.
export function soleLeader(rows, valueOf) {
  const ranked = rows.filter((row) => valueOf(row) > 0).sort((a, b) => valueOf(b) - valueOf(a));
  if (ranked.length === 0) return null;
  return ranked.length > 1 && valueOf(ranked[0]) === valueOf(ranked[1]) ? null : ranked[0];
}
