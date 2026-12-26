/**
 * The two funnels on the Assessments page, for one period of Eastern days. Read-only.
 * Only photos sent in through the public page count: an assessment staff made never saw the teaser. Everything is counted
 * for the photos sent in during the period, whenever the later steps happened. Booked comes from the lead's own
 * attribution row, which every channel uses.
 */
const db = require('../models/db');
const { chartWindow } = require('./chart-window');
const { TYPES } = require('./photo-assessment-create');

const FUNNELS = ['lawn', 'pest'];

function steps(type, from, before) {
  const { table, scope = (query) => query } = TYPES[type];
  const booked = `EXISTS (SELECT 1 FROM ad_service_attribution asa WHERE asa.lead_id = ${table}.lead_id AND asa.funnel_stage IN ('booked', 'completed'))`;
  return scope(db(table).where({ source: 'public_funnel' })).where('created_at', '>=', from).where('created_at', '<', before)
    .select(
      db.raw('COUNT(*)::int AS analyzed'),
      db.raw('COUNT(claimed_at)::int AS claimed'),
      db.raw('COUNT(report_first_viewed_at)::int AS viewed'),
      db.raw('COUNT(lead_id)::int AS leads'),
      db.raw(`COUNT(*) FILTER (WHERE ${booked})::int AS booked`),
    ).first();
}

async function assessmentCharts(period, now = new Date()) {
  const { unit, unfinished, buckets, from, before } = chartWindow(period, now);
  const counts = await Promise.all(FUNNELS.map((type) => steps(type, from, before)));
  return { period, unit, unfinished, buckets, ...Object.fromEntries(FUNNELS.map((type, i) => [type, counts[i]])) };
}

module.exports = { assessmentCharts };
