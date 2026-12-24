// What the Wrap-up re-entry countdown starts from for the products picked on the screen. The minutes come from
// productReentryFloor, the floor the completion applies, so the screen shows what the customer's report will count down.
// The words come from the report's own re-entry rule (service-report/lawn-report-facts.js visitReentry).
const db = require('../models/db');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PRODUCTS = 50;
const RULE_NOTE = {
  dry: 'Label: keep off until dry.',
  watered_in_and_dry: 'Label: keep off until watered in and dry.',
};

/** The product ids of a `productIds=a,b` query value: uuids only, each once, bounded. */
function parseProductIds(raw) {
  const ids = String(raw || '').split(',').map((id) => id.trim().toLowerCase()).filter((id) => UUID_RE.test(id));
  return [...new Set(ids)].slice(0, MAX_PRODUCTS);
}

const hoursOf = (row) => {
  const hours = Number(row.rei_hours);
  return Number.isFinite(hours) && hours > 0 ? hours : 0;
};
const nameList = (rows) => rows.map((row) => row.name).join(', ');

// The products whose label states no hours: their shared condition, or the names of the ones not confirmed.
function conditionNote(rows) {
  const { approvedReportProductFacts } = require('./service-report/report-data');
  const { visitReentry } = require('./service-report/lawn-report-facts');
  // The method only matters for a granule with no watering rule, which reads as "not confirmed".
  const visit = visitReentry(rows.map((row) => ({
    id: row.id, application_method: row.application_method || 'broadcast_spray', approved_report_product_facts: approvedReportProductFacts(row),
  })));
  if (RULE_NOTE[visit.rule]) return RULE_NOTE[visit.rule];
  const unknown = new Set(visit.products.filter((p) => p.rule === null).map((p) => p.id));
  return `Label re-entry time not confirmed: ${nameList(rows.filter((row) => unknown.has(String(row.id))))}.`;
}

// Every product is spoken for: the longest label hours, then what the rest ask for.
function labelNote(rows) {
  const longest = rows.reduce((top, row) => (hoursOf(row) > hoursOf(top) ? row : top), rows[0]);
  const rest = rows.filter((row) => !hoursOf(row));
  return [
    hoursOf(longest) ? `Label: ${hoursOf(longest)} hours (${longest.name}).` : null,
    rest.length ? conditionNote(rest) : null,
  ].filter(Boolean).join(' ');
}

/** { minutes, note } for the picked products, or null when none resolve. */
async function reentryLabelSeed(productIds, knex = db) {
  if (!productIds.length) return null;
  const { productReentryFloor } = require('./complete-scheduled-service');
  const [floor, rows] = await Promise.all([
    productReentryFloor(knex, productIds.map((productId) => ({ productId }))),
    knex('products_catalog').whereIn('id', productIds).orderBy('name'),
  ]);
  return rows.length ? { minutes: floor.minutes || 0, note: labelNote(rows) } : null;
}

module.exports = { parseProductIds, reentryLabelSeed };
