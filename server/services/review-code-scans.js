/**
 * Scans of the /rv review codes (printed cards, badges, and the code in the staff app), for the Reviews page.
 * Rows are made by ops/agents/ensure-review-count-codes.js. A badge scan counts for its office and for its technician.
 */
const db = require('../models/db');
const { WAVES_LOCATIONS } = require('../config/locations');

const TECH_PREFIX = 'review-tech-';

// null until the counting rows exist: no rows means nothing was counted, which is not the same as 0 scans.
async function reviewCodeScans(days, database = db) {
  const officeNames = new Map(WAVES_LOCATIONS.map((office) => [`review-${office.id}`, office.name]));
  const rows = await database('short_codes as c')
    .leftJoin('short_code_clicks as k', function onWindow() {
      this.on('k.short_code_id', 'c.id').andOn('k.clicked_at', '>=', database.raw('?', [new Date(Date.now() - days * 24 * 3600000)]));
    })
    .where((q) => q.whereIn('c.code', [...officeNames.keys()]).orWhereLike('c.code', `${TECH_PREFIX}%`))
    .groupBy('c.code')
    .select('c.code', database.raw('COUNT(k.id)::int as scans'));
  const offices = rows.filter((row) => officeNames.has(row.code)).map((row) => ({ name: officeNames.get(row.code), scans: row.scans }));
  if (!offices.length) return null;
  return {
    days,
    scans: offices.reduce((sum, office) => sum + office.scans, 0),
    offices: offices.sort((a, b) => b.scans - a.scans),
    badges: rows.filter((row) => !officeNames.has(row.code)).map((row) => ({ tech: row.code.slice(TECH_PREFIX.length), scans: row.scans })),
  };
}

module.exports = { reviewCodeScans };
