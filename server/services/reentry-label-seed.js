// The one re-entry line a lawn completion shows, from the labels of the products picked on the screen. The minutes
// come from productReentryFloor, the floor the completion applies. The words come from the report's own re-entry rule (service-report/lawn-report-facts.js visitReentry).
const db = require('../models/db');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PRODUCTS = 50;
const CONDITION = { dry: 'Once dry', watered_in_and_dry: 'Once watered in and dry' };

/** The product ids of a `productIds=a,b` query value: uuids only, each once, bounded. */
function parseProductIds(raw) {
  const ids = String(raw || '').split(',').map((id) => id.trim().toLowerCase()).filter((id) => UUID_RE.test(id));
  return [...new Set(ids)].slice(0, MAX_PRODUCTS);
}

const hoursOf = (row) => {
  const hours = Number(row.rei_hours);
  return Number.isFinite(hours) && hours > 0 ? hours : 0;
};

// The shared condition of the products whose label states no hours, or null when one is not confirmed.
function conditionOf(rows) {
  const { approvedReportProductFacts } = require('./service-report/report-data');
  const { visitReentry } = require('./service-report/lawn-report-facts');
  // The method only matters for a granule with no watering rule, which reads as "not confirmed".
  const visit = visitReentry(rows.map((row) => ({
    id: row.id, application_method: row.application_method || 'broadcast_spray', approved_report_product_facts: approvedReportProductFacts(row),
  })));
  return CONDITION[visit.rule] || null;
}

// "Once dry", "Once watered in and dry", "12 hours", or "12 hours and once dry". A product whose label is not
// confirmed leaves the visit on the minutes its report counts down.
function labelTime(rows, minutes) {
  const hours = Math.max(...rows.map(hoursOf));
  const rest = rows.filter((row) => !hoursOf(row));
  const condition = rest.length ? conditionOf(rest) : null;
  if (rest.length && !condition) return minutes >= 60 ? `${minutes / 60} hours` : `${minutes} minutes`;
  if (!hours) return condition;
  return condition ? `${hours} hours and ${condition.toLowerCase()}` : `${hours} hours`;
}

/** { minutes, time } for the picked products (never under the line's own minutes), or null when none resolve. */
async function reentryLabelSeed(productIds, defaultMinutes, knex = db) {
  if (!productIds.length) return null;
  const { productReentryFloor } = require('./complete-scheduled-service');
  const [floor, rows] = await Promise.all([
    productReentryFloor(knex, productIds.map((productId) => ({ productId }))),
    knex('products_catalog').whereIn('id', productIds).orderBy('name'),
  ]);
  const minutes = Math.max(defaultMinutes, floor.minutes || 0);
  return rows.length ? { minutes, time: labelTime(rows, minutes) } : null;
}

module.exports = { parseProductIds, reentryLabelSeed };
