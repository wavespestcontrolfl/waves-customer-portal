/**
 * Clicks from Google search on the main site, in 7-day blocks counted back from
 * the newest day synced. A block with a missing day would look like a drop, so
 * the list stops at the first one that is not complete. Read only.
 */
const db = require('../../models/db');
const { addDateOnlyDays, dateOnlyString } = require('../../utils/date-only');

const SITE = 'wavespestcontrol.com';
const WEEKS = 12;

function groupWeeks(rows, latest) {
  const byDay = new Map(rows.map((row) => [dateOnlyString(row.date), Number(row.clicks) || 0]));
  const weeks = [];
  for (let w = 0; w < WEEKS; w += 1) {
    const end = addDateOnlyDays(latest, -7 * w);
    const days = Array.from({ length: 7 }, (_, d) => byDay.get(addDateOnlyDays(end, -d)));
    if (days.includes(undefined)) break;
    weeks.unshift({ start: addDateOnlyDays(end, -6), end, clicks: days.reduce((sum, clicks) => sum + clicks, 0) });
  }
  return weeks;
}

async function weeklyClicks() {
  const site = () => db('gsc_performance_daily').where({ device: 'all', domain: SITE });
  const newest = await site().max('date as latest').first();
  const latest = dateOnlyString(newest?.latest);
  if (!latest) return [];
  const rows = await site()
    .where('date', '>', addDateOnlyDays(latest, -7 * WEEKS))
    .groupBy('date')
    .select('date')
    .sum('clicks as clicks');
  return groupWeeks(rows, latest);
}

module.exports = { weeklyClicks, groupWeeks };
